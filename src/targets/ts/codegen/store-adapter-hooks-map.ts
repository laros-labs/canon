/**
 * Recursive `EntityHandle <-> EntityKey` type lowering and value mapping helpers
 * for Track 4B `<area>.adapter-hooks.canon.ts`.
 */

import { needsBoxedOption } from '../../../core/ir/canonical.ts';
import { unwrapType, type SemType } from '../../../core/types.ts';
import { sanitizeIdent, typeKey } from './names.ts';
import { hasLocalEntityRef } from './store-post-constraints.ts';
import { storeTypeToTS, type StoreAreaPlan } from './store-types.ts';

export type HandleMapDirection = 'handleToKey' | 'keyToHandle';

export interface OracleMapNeeds {
  readonly storeTypeImports: Set<string>;
  usesCanonOption: boolean;
  usesCanonResult: boolean;
  usesCanonInterval: boolean;
  usesBoxedOptRuntime: boolean;
  usesResultRuntime: boolean;
}

/** Lowers a Canon type to its Oracle TS representation where local entity refs use `EntityHandle<Kind>`. */
export function oracleTypeToTS(t: SemType, plan: StoreAreaPlan, needs: OracleMapNeeds): string {
  const localArea = plan.area.areaName;
  if (t.kind === 'refined_alias') {
    if (!hasLocalEntityRef(t.base, localArea)) {
      const n = plan.tsNameByKey.get(typeKey(t.area, t.name));
      if (n !== undefined) {
        needs.storeTypeImports.add(n);
        return n;
      }
    }
    return oracleTypeToTS(t.base, plan, needs);
  }
  const u = unwrapType(t);
  switch (u.kind) {
    case 'entity':
      if (u.area === localArea) return `EntityHandle<${JSON.stringify(u.name)}>`;
      return storeTypeToTS(t, plan);
    case 'option':
      if (needsBoxedOption(u.elem)) {
        needs.usesCanonOption = true;
        return `CanonOption<${oracleTypeToTS(u.elem, plan, needs)}>`;
      }
      return `${oracleTypeToTS(u.elem, plan, needs)} | null`;
    case 'result':
      needs.usesCanonResult = true;
      return `CanonResult<${oracleTypeToTS(u.ok, plan, needs)}, ${oracleTypeToTS(u.err, plan, needs)}>`;
    case 'list':
    case 'set':
      return `readonly (${oracleTypeToTS(u.elem, plan, needs)})[]`;
    case 'map':
      return `readonly (readonly [${oracleTypeToTS(u.key, plan, needs)}, ${oracleTypeToTS(u.value, plan, needs)}])[]`;
    case 'tuple':
      return `readonly [${u.elems.map(el => oracleTypeToTS(el, plan, needs)).join(', ')}]`;
    case 'interval':
      needs.usesCanonInterval = true;
      return `CanonInterval<${oracleTypeToTS(u.elem, plan, needs)}>`;
    case 'record': {
      if (!hasLocalEntityRef(u, localArea) && u.area !== undefined && u.name !== undefined) {
        const n = plan.tsNameByKey.get(typeKey(u.area, u.name));
        if (n !== undefined) {
          needs.storeTypeImports.add(n);
          return n;
        }
      }
      const fs = [...u.fields.entries()].map(([fn, ft]) => `readonly ${sanitizeIdent(fn)}: ${oracleTypeToTS(ft, plan, needs)}`);
      return fs.length > 0 ? `{ ${fs.join('; ')} }` : 'Record<string, never>';
    }
    case 'union': {
      if (!hasLocalEntityRef(u, localArea)) {
        const n = plan.tsNameByKey.get(typeKey(u.area, u.name));
        if (n !== undefined) {
          needs.storeTypeImports.add(n);
          return n;
        }
      }
      const branches = [...u.variants.entries()].map(([vn, argTs]) => {
        const nf = u.namedVariants?.get(vn);
        if (nf !== undefined) {
          const ps = nf.map(f => `readonly ${sanitizeIdent(f.name)}: ${oracleTypeToTS(f.type, plan, needs)}`);
          return `{ readonly kind: ${JSON.stringify(vn)}${ps.length > 0 ? '; ' + ps.join('; ') : ''} }`;
        }
        if (argTs.length === 0) return `{ readonly kind: ${JSON.stringify(vn)} }`;
        return `{ readonly kind: ${JSON.stringify(vn)}; readonly args: readonly [${argTs.map(a => oracleTypeToTS(a, plan, needs)).join(', ')}] }`;
      });
      return branches.length > 0 ? branches.join(' | ') : 'never';
    }
    default:
      return storeTypeToTS(t, plan);
  }
}

/**
 * Emits a TypeScript expression that recursively translates local entity references
 * between `EntityHandle<Kind>` and physical `EntityKey` across `entity`, `option`,
 * `list`, `set`, `tuple`, `record`, `map`, `union`, and `result`.
 */
export function emitHandleKeyMapExpr(
  valExpr: string,
  t: SemType,
  plan: StoreAreaPlan,
  dir: HandleMapDirection,
  mapVar: string,
  needs: OracleMapNeeds,
  depth = 0,
): string {
  const localArea = plan.area.areaName;
  const u = unwrapType(t);
  if (!hasLocalEntityRef(u, localArea)) return valExpr;
  const v = `_v${depth}`;
  switch (u.kind) {
    case 'entity':
      if (u.area !== localArea) return valExpr;
      if (dir === 'handleToKey') {
        return `(() => { const _k = ${mapVar}.${u.name}.get(${valExpr}); if (_k === undefined) throw new Error(\`Unknown ${u.name} handle: \${String(${valExpr})}\`); return _k; })()`;
      }
      return `(() => { const _h = ${mapVar}.${u.name}.get(storeKeyTag(${valExpr})); if (_h === undefined) throw new Error(\`Unknown ${u.name} key: \${storeKeyTag(${valExpr})}\`); return _h; })()`;
    case 'option': {
      const inner = emitHandleKeyMapExpr(v, u.elem, plan, dir, mapVar, needs, depth + 1);
      if (needsBoxedOption(u.elem)) {
        needs.usesBoxedOptRuntime = true;
        return `((_o) => _o.tag === "some" ? canonSome(((${v}) => ${inner})(_o.value)) : canonNone())(${valExpr})`;
      }
      return `((${v}) => ${v} === null ? null : ${inner})(${valExpr})`;
    }
    case 'list':
    case 'set': {
      const inner = emitHandleKeyMapExpr(v, u.elem, plan, dir, mapVar, needs, depth + 1);
      return `(${valExpr}).map((${v}) => ${inner})`;
    }
    case 'tuple': {
      const elems = u.elems.map((el, i) => emitHandleKeyMapExpr(`${v}[${i}]`, el, plan, dir, mapVar, needs, depth + 1));
      return `((${v}) => ([${elems.join(', ')}] as const))(${valExpr})`;
    }
    case 'record': {
      const updates: string[] = [];
      for (const [fn, ft] of u.fields) {
        const sfn = sanitizeIdent(fn);
        const mapped = emitHandleKeyMapExpr(`${v}.${sfn}`, ft, plan, dir, mapVar, needs, depth + 1);
        if (mapped !== `${v}.${sfn}`) updates.push(`${sfn}: ${mapped}`);
      }
      return updates.length > 0 ? `((${v}) => ({ ...${v}, ${updates.join(', ')} }))(${valExpr})` : valExpr;
    }
    case 'map': {
      const kMapped = emitHandleKeyMapExpr(`${v}[0]`, u.key, plan, dir, mapVar, needs, depth + 1);
      const vMapped = emitHandleKeyMapExpr(`${v}[1]`, u.value, plan, dir, mapVar, needs, depth + 1);
      return `(${valExpr}).map((${v}) => ([${kMapped}, ${vMapped}] as const))`;
    }
    case 'result': {
      needs.usesResultRuntime = true;
      const okMapped = emitHandleKeyMapExpr(`${v}.value`, u.ok, plan, dir, mapVar, needs, depth + 1);
      const errMapped = emitHandleKeyMapExpr(`${v}.value`, u.err, plan, dir, mapVar, needs, depth + 1);
      return `((${v}) => ${v}.ok ? ok(${okMapped}) : err(${errMapped}))(${valExpr})`;
    }
    case 'union': {
      const targetTs = dir === 'handleToKey' ? storeTypeToTS(t, plan) : oracleTypeToTS(t, plan, needs);
      if (dir === 'handleToKey') {
        const n = plan.tsNameByKey.get(typeKey(u.area, u.name));
        if (n !== undefined) needs.storeTypeImports.add(n);
      }
      const cases: string[] = [];
      for (const [vn, argTs] of u.variants) {
        const nf = u.namedVariants?.get(vn);
        if (nf !== undefined) {
          const props = nf.map(f => {
            const sfn = sanitizeIdent(f.name);
            return `${sfn}: ${emitHandleKeyMapExpr(`${v}.${sfn}`, f.type, plan, dir, mapVar, needs, depth + 1)}`;
          });
          cases.push(
            `case ${JSON.stringify(vn)}: return { kind: ${JSON.stringify(vn)} as const${props.length > 0 ? ', ' + props.join(', ') : ''} };`,
          );
        } else if (argTs.length === 0) {
          cases.push(`case ${JSON.stringify(vn)}: return { kind: ${JSON.stringify(vn)} as const };`);
        } else {
          const mappedArgs = argTs.map((at, i) => emitHandleKeyMapExpr(`${v}.args[${i}]`, at, plan, dir, mapVar, needs, depth + 1));
          cases.push(
            `case ${JSON.stringify(vn)}: return { kind: ${JSON.stringify(vn)} as const, args: [${mappedArgs.join(', ')}] as const };`,
          );
        }
      }
      return `((${v}): ${targetTs} => { switch (${v}.kind) { ${cases.join(' ')} } })(${valExpr})`;
    }
    default:
      return valExpr;
  }
}
