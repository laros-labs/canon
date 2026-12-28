/**
 * Pure Canon 1.0 `port` declaration checker:
 * - Builds and caches `PortPlan`s per `AreaEnv` (`getAreaPortPlans`).
 * - Validates every `op` returns `Result<Ok, Err>` (`E823`) and exposes no `ghost` / storage-only fields (`E320`).
 * - Validates every `op` `requires`/`ensures` contract via Slice B's `buildContractSpecPlan` & `validateContractPredicate`.
 * - Emits `W830` via `classifyPortMetadataReview` for ambiguous retry metadata or unsynthesizable fake outputs.
 * - Enforces transitive pure/tx/component isolation (`E822`) with full call path via `classifyPortContextIsolation` / `forbiddenPortPath`.
 *
 * Pure module: zero `node:*`, `bun:*`, or `typescript` imports.
 */

import type { Decl, PortDecl } from '../ast.ts';
import type { Diagnostic } from '../diagnostics.ts';
import { addDiag, fileForSpan, resolveTypeExpr, type AreaEnv, type ProgramEnv } from '../env.ts';
import { buildContractSpecPlan, isResultSemType, type DependencyPath } from '../glue/contracts.ts';
import { resolveIdempotencyKeyPlan } from '../glue/port-codegen-plan.ts';
import {
  classifyPortMetadataReview,
  classifyPortOpSignature,
  forbiddenPortPath,
  type PortOpPlan,
  type PortPlan,
  type PortRefContext,
} from '../glue/port-plan.ts';
import { type SemType } from '../types.ts';
import { buildTransitiveCallGraph, collectDeclaredPortNames, validateContractPlanPredicates } from './extern-check.ts';

const AREA_PORT_PLANS = new WeakMap<AreaEnv, ReadonlyMap<string, PortPlan>>();

/** Returns cached `PortPlan`s for all `PortDecl`s inside `area`. */
export function getAreaPortPlans(area: AreaEnv): ReadonlyMap<string, PortPlan> {
  return AREA_PORT_PLANS.get(area) ?? new Map();
}

/** Returns `true` when `semType` transitively references an entity or ghost field (`E320`). */
function exposesGhostOrStorageField(semType: SemType, area: AreaEnv, seen: Set<SemType> = new Set()): boolean {
  if (seen.has(semType)) return false;
  seen.add(semType);
  switch (semType.kind) {
    case 'entity':
    case 'state':
      return true;
    case 'option':
    case 'list':
    case 'set':
      return exposesGhostOrStorageField(semType.elem, area, seen);
    case 'map':
      return exposesGhostOrStorageField(semType.key, area, seen) || exposesGhostOrStorageField(semType.value, area, seen);
    case 'result':
      return exposesGhostOrStorageField(semType.ok, area, seen) || exposesGhostOrStorageField(semType.err, area, seen);
    case 'tuple':
      return semType.elems.some(e => exposesGhostOrStorageField(e, area, seen));
    case 'record': {
      const recDecl =
        semType.name !== undefined ? area.spec.decls.find(d => d.kind === 'RecordDecl' && d.name.name === semType.name) : undefined;
      if (recDecl !== undefined && recDecl.kind === 'RecordDecl') {
        for (const m of recDecl.mixins ?? []) {
          const mDecl = area.spec.decls.find(
            d => d.kind === 'MixinDecl' && d.name.name === (m.target.kind === 'named' ? m.target.ref.name.name : ''),
          );
          if (mDecl !== undefined && mDecl.kind === 'MixinDecl' && mDecl.fields.some(f => f.isGhost === true)) return true;
        }
      }
      return [...semType.fields.values()].some(ft => exposesGhostOrStorageField(ft, area, seen));
    }
    case 'union': {
      for (const args of semType.variants.values()) {
        if (args.some(a => exposesGhostOrStorageField(a, area, seen))) return true;
      }
      if (semType.namedVariants !== undefined) {
        for (const fs of semType.namedVariants.values()) {
          if (fs.some(f => exposesGhostOrStorageField(f.type, area, seen))) return true;
        }
      }
      return false;
    }
    case 'refined_alias':
      return exposesGhostOrStorageField(semType.base, area, seen);
    default:
      return false;
  }
}

function canFakeSynthesizeType(t: SemType): boolean {
  switch (t.kind) {
    case 'bool':
    case 'int':
    case 'decimal':
    case 'string':
    case 'bytes':
    case 'unit':
    case 'option':
    case 'list':
    case 'set':
    case 'map':
    case 'tuple':
    case 'record':
    case 'enum':
    case 'refined':
      return true;
    case 'result':
      return canFakeSynthesizeType(t.ok) && canFakeSynthesizeType(t.err);
    case 'refined_alias':
      return canFakeSynthesizeType(t.base);
    case 'union':
      return t.variants.size > 0 || (t.namedVariants?.size ?? 0) > 0;
    default:
      return false;
  }
}

function declToPortRefContext(decl: Decl): PortRefContext | null {
  switch (decl.kind) {
    case 'RuleDecl':
    case 'GridDecl':
      return 'ctx_rule_or_grid';
    case 'ViewDecl':
      return 'ctx_view';
    case 'CheckDecl':
    case 'EffectDecl':
      return 'ctx_check_or_effect';
    case 'QueryDecl':
    case 'ActionDecl':
      return 'ctx_query_or_action';
    case 'ExternFnDecl':
      return 'ctx_extern_contract';
    case 'ConstDecl':
    case 'InvariantDecl':
      return 'ctx_const_or_invariant';
    default:
      return null;
  }
}

/** Builds `PortPlan`s for `area` without mutating diagnostics (safe for lazy codegen lookup). */
export function buildAreaPortPlans(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): ReadonlyMap<string, PortPlan> {
  const plans = new Map<string, PortPlan>();
  for (const decl of area.spec.decls) {
    if (decl.kind !== 'PortDecl') continue;
    const declFile = fileForSpan(area, decl.span);
    const ops: PortOpPlan[] = decl.ops.map(op => {
      const params = op.params.map(p => ({ name: p.name.name, type: resolveTypeExpr(area, program, p.type, diags), span: p.span }));
      const returnType = resolveTypeExpr(area, program, op.returnType, diags);
      const contract = buildContractSpecPlan({
        area: area.areaName,
        ownerName: `${decl.name.name}.${op.name.name}`,
        ownerKind: 'port_op',
        params,
        returnType,
        contracts: op.contracts,
        file: declFile,
        span: op.span,
      });
      return {
        portName: decl.name.name,
        opName: op.name.name,
        tags: op.tags,
        isReadOnly: op.tags.includes('read_only'),
        isIdempotent: op.tags.includes('idempotent'),
        contract,
        span: op.span,
      };
    });
    plans.set(decl.name.name, {
      area: area.areaName,
      name: decl.name.name,
      qualifiedName: `${area.areaName}::${decl.name.name}`,
      isPub: decl.isPub === true,
      file: declFile,
      span: decl.span,
      ops,
    });
  }
  return plans;
}

/** Lazily builds and caches `PortPlan`s for `area` (used by `--features port` codegen). */
export function ensureAreaPortPlans(area: AreaEnv, program: ProgramEnv): ReadonlyMap<string, PortPlan> {
  const cached = AREA_PORT_PLANS.get(area);
  if (cached !== undefined) return cached;
  const built = buildAreaPortPlans(area, program, []);
  AREA_PORT_PLANS.set(area, built);
  return built;
}

function findPathToPort(
  start: string,
  directCalls: ReadonlyMap<string, ReadonlySet<string>>,
  portTargets: ReadonlySet<string>,
): { readonly helpers: readonly string[]; readonly terminal: string } | null {
  const queue: Array<{ readonly node: string; readonly trail: readonly string[] }> = [];
  const seen = new Set<string>([start]);
  for (const nxt of directCalls.get(start) ?? []) {
    queue.push({ node: nxt, trail: [] });
  }
  while (queue.length > 0) {
    const { node, trail } = queue.shift()!;
    const tail = node.split('::').pop() ?? node;
    const prefix = tail.includes('.') ? tail.split('.')[0]! : tail;
    if (portTargets.has(node) || portTargets.has(tail) || portTargets.has(prefix)) {
      return { helpers: trail, terminal: node };
    }
    if (seen.has(node)) continue;
    seen.add(node);
    for (const nxt of directCalls.get(node) ?? []) {
      if (!seen.has(nxt)) queue.push({ node: nxt, trail: [...trail, node] });
    }
  }
  return null;
}

/** Checks all `PortDecl`s and transitive port-isolation boundaries (`E822`, `E823`, `E320`, `E824`, `W830`). */
export function checkAreaPorts(area: AreaEnv, program: ProgramEnv, diags: Diagnostic[]): ReadonlyMap<string, PortPlan> {
  const plans = buildAreaPortPlans(area, program, diags);
  AREA_PORT_PLANS.set(area, plans);
  const declaredPorts = collectDeclaredPortNames(program);

  // 1. Validate each PortDecl op signature, contract predicates, and metadata review warnings.
  for (const plan of plans.values()) {
    for (const op of plan.ops) {
      const returnsResult = isResultSemType(op.contract.returnType);
      const exposesGhost =
        op.contract.params.some(p => exposesGhostOrStorageField(p.type, area)) || exposesGhostOrStorageField(op.contract.returnType, area);
      const sigVerdict = classifyPortOpSignature(returnsResult, exposesGhost);
      if (sigVerdict === 'port_sig_reject_e823') {
        addDiag(diags, 'E823', plan.file, op.span, `Port operation "${plan.name}.${op.opName}" must return a typed Result<Ok, Err>.`, {
          area: area.areaName,
        });
      } else if (sigVerdict === 'port_sig_reject_ghost_payload_e320') {
        addDiag(
          diags,
          'E320',
          plan.file,
          op.span,
          `Port operation "${plan.name}.${op.opName}" must not expose ghost or storage-only fields.`,
          { area: area.areaName },
        );
      }

      const ambiguousRetry = op.isReadOnly && op.isIdempotent;
      const canSynth = returnsResult && canFakeSynthesizeType(op.contract.returnType);
      const missingIdemKey = op.isIdempotent && resolveIdempotencyKeyPlan(op).mode === 'none';
      if (missingIdemKey || classifyPortMetadataReview(ambiguousRetry, canSynth, false) === 'port_meta_warn_w830') {
        addDiag(
          diags,
          'W830',
          plan.file,
          op.span,
          missingIdemKey
            ? `Port operation "${plan.name}.${op.opName}" is @idempotent but has no unambiguous idempotency key parameter or record field (add idempotency_key/operation_id/op_key/key/request_id).`
            : ambiguousRetry
              ? `Port operation "${plan.name}.${op.opName}" declares both @read_only and @idempotent (review retry semantics).`
              : `Port operation "${plan.name}.${op.opName}" return type cannot be synthesized cleanly by generated fake without an explicit handler.`,
          { area: area.areaName },
        );
      }

      // Contract validation (reusing shared validateContractPlanPredicates from extern-check.ts).
      validateContractPlanPredicates({
        plan: op.contract,
        area,
        program,
        diags,
        hasCycle: false,
        classifyIdent: (id): DependencyPath | null => {
          if (declaredPorts.has(id)) return { helpers: [], terminal: id, kind: 'dep_port' };
          if (area.stateFields.has(id)) return { helpers: [], terminal: id, kind: 'dep_state' };
          const call = area.callables.get(id) ?? area.importedCallables.get(id);
          if (call !== undefined && call.kind === 'binds_fn') return { helpers: [], terminal: id, kind: 'dep_extern' };
          return { helpers: [], terminal: id, kind: 'dep_pure' };
        },
      });
    }
  }

  // 2. Enforce transitive port isolation across all non-host declaration contexts (E822 with full call path).
  if (declaredPorts.size > 0) {
    const { directCalls } = buildTransitiveCallGraph(program);
    for (const decl of area.spec.decls) {
      const ctx = declToPortRefContext(decl);
      if (ctx === null) continue;
      const nm = 'name' in decl && typeof decl.name === 'object' && 'name' in decl.name ? decl.name.name : undefined;
      if (nm === undefined) continue;
      const hit = findPathToPort(`${area.areaName}::${nm}`, directCalls, declaredPorts);
      if (hit === null) continue;
      const blocked = forbiddenPortPath(ctx, { helpers: hit.helpers, terminal: hit.terminal, kind: 'dep_port' });
      if (blocked !== null) {
        const trail = blocked.helpers.length > 0 ? `${blocked.helpers.join(' -> ')} -> ${blocked.terminal}` : blocked.terminal;
        addDiag(
          diags,
          'E822',
          fileForSpan(area, decl.span),
          decl.span,
          `Port capability "${blocked.terminal}" is forbidden in ${ctx} "${nm}" (path: ${trail}).`,
          { area: area.areaName },
        );
      }
    }
  }

  return plans;
}

export type { PortDecl };
