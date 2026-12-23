import type { IrEffect } from '../../../core/ir/types.ts';
import { cloneCompileCtx, hasIdentUsage, type CompileContext } from './context.ts';
import { compileIrExpr } from './expr.ts';
import { vName } from './names.ts';
import { compileRuntimeRefinementCheck } from './refinements.ts';

/** Emits imperative post-state effects including `block` (`effect` call inlining). */
export function emitIrEffects(lines: string[], effects: readonly IrEffect[], eCtx: CompileContext, pad: string): void {
  for (const eff of effects) {
    switch (eff.kind) {
      case 'assign_state': {
        const valCode = compileIrExpr(eff.value, eCtx);
        lines.push(
          `${pad}if (stateWriteKeys.has(${JSON.stringify(eff.field)})) throw new SpecDuplicateWriteError(${JSON.stringify(`Duplicate write to state.${eff.field}`)});`,
        );
        lines.push(`${pad}stateWriteKeys.add(${JSON.stringify(eff.field)});`);
        lines.push(`${pad}nextStateFields.${eff.field} = ${valCode};`);
        break;
      }
      case 'assign_entity': {
        const rootCode = eCtx.vars.get(eff.targetVar) ?? vName(eff.targetVar);
        const valCode = compileIrExpr(eff.value, eCtx);
        lines.push(
          `${pad}{ const _lk = \`\${${rootCode}}.${eff.field}\`; if (entityWriteKeys.has(_lk)) throw new SpecDuplicateWriteError(\`Duplicate write to \${_lk}\`); entityWriteKeys.add(_lk); entityUpdates_${eff.entityName}.push({ handle: ${rootCode}, patch: { ${eff.field}: ${valCode} } }); }`,
        );
        break;
      }
      case 'destroy': {
        const tCode = eCtx.vars.get(eff.targetVar) ?? vName(eff.targetVar);
        lines.push(`${pad}destroys_${eff.entityName}.push(${tCode});`);
        break;
      }
      case 'block': {
        const subVars = new Map(eCtx.vars);
        const subTypes = new Map(eCtx.varTypes);
        lines.push(`${pad}{`);
        const innerPad = pad + '  ';
        const innerLines: string[] = [];
        for (const b of eff.bindings) {
          const bn = vName(b.name);
          const valCode = compileIrExpr(b.value, eCtx);
          innerLines.push(`${innerPad}const ${bn} = ${valCode};`);
          if (b.needsRefinement) {
            const rf = compileRuntimeRefinementCheck(bn, b.type, `effect binding ${b.name}`, eCtx);
            if (rf !== null) innerLines.push(`${innerPad}${rf}`);
          }
          subVars.set(b.name, bn);
          subTypes.set(b.name, b.type);
        }
        emitIrEffects(innerLines, eff.effects, cloneCompileCtx(eCtx, { vars: subVars, varTypes: subTypes }), innerPad);
        lines.push(...innerLines);
        lines.push(`${pad}}`);
        break;
      }
      case 'if': {
        lines.push(`${pad}if (${compileIrExpr(eff.condition, eCtx)}) {`);
        emitIrEffects(lines, eff.thenEffects, eCtx, pad + '  ');
        if (eff.elseEffects !== undefined) {
          lines.push(`${pad}} else {`);
          emitIrEffects(lines, eff.elseEffects, eCtx, pad + '  ');
        }
        lines.push(`${pad}}`);
        break;
      }
      case 'for_each': {
        const iv = vName(eff.item);
        const subVars = new Map(eCtx.vars);
        subVars.set(eff.item, iv);
        const subTypes = new Map(eCtx.varTypes);
        subTypes.set(eff.item, eff.entityType);
        const loopCtx = cloneCompileCtx(eCtx, { vars: subVars, varTypes: subTypes });
        lines.push(`${pad}for (const ${iv} of canonSort([...state.entities.${eff.entityName}.keys()], compareHandles)) {`);
        const whereCode = eff.where !== undefined ? compileIrExpr(eff.where, loopCtx) : null;
        const bodyLines: string[] = [];
        emitIrEffects(bodyLines, eff.effects, loopCtx, pad + '  ');
        if (!hasIdentUsage(`${whereCode ?? ''}\n${bodyLines.join('\n')}`, iv)) lines.push(`${pad}  void ${iv};`);
        if (whereCode !== null) lines.push(`${pad}  if (!(${whereCode})) continue;`);
        lines.push(...bodyLines);
        lines.push(`${pad}}`);
        break;
      }
      case 'for_each_in': {
        const iv = vName(eff.item);
        const iterCode = compileIrExpr(eff.iter, eCtx);
        const subVars = new Map(eCtx.vars);
        subVars.set(eff.item, iv);
        const subTypes = new Map(eCtx.varTypes);
        subTypes.set(eff.item, eff.itemType);
        const loopCtx = cloneCompileCtx(eCtx, { vars: subVars, varTypes: subTypes });
        lines.push(`${pad}for (const ${iv} of ${iterCode}) {`);
        const bodyLines: string[] = [];
        emitIrEffects(bodyLines, eff.effects, loopCtx, pad + '  ');
        if (!hasIdentUsage(bodyLines.join('\n'), iv)) lines.push(`${pad}  void ${iv};`);
        lines.push(...bodyLines);
        lines.push(`${pad}}`);
        break;
      }
      case 'ghost_block':
        emitIrEffects(lines, eff.effects, eCtx, pad);
        break;
      case 'hole': {
        const msg = eff.question !== undefined ? `Unresolved question hole ? (${eff.question})` : 'Unresolved question hole ?';
        lines.push(`${pad}throw new Error(${JSON.stringify(msg)});`);
        break;
      }
    }
  }
}
