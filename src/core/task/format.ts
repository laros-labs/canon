import { escapeString } from '../formatter/comments.ts';
import type { AllowCodeItem, AllowSpecItem, ReproEntry, TaskContractFile, TaskSymbolRef } from './types.ts';

function formatSymbolRef(ref: TaskSymbolRef): string {
  const sym = ref.isQuotedName ? escapeString(ref.symbol) : ref.symbol;
  return `${ref.area}::${sym}`;
}

function formatAllowSpecItem(item: AllowSpecItem): string {
  if (item.kind === 'add_kind') {
    return `+${item.declKind} ${item.area}`;
  }
  const sym = item.isQuotedName ? escapeString(item.symbol) : item.symbol;
  if (!item.add) return `${item.area}::${sym}`;
  if (item.declKind !== undefined) return `+${item.declKind} ${item.area}::${sym}`;
  return `+${item.area}::${sym}`;
}

function formatAllowCodeItem(item: AllowCodeItem): string {
  switch (item.kind) {
    case 'owns':
      return `owns(${item.area})`;
    case 'owns_glue': {
      if (item.role === undefined) return `owns_glue(${item.area})`;
      const roleStr = item.role.target !== undefined ? `${item.role.kind}(${item.role.target})` : item.role.kind;
      return `owns_glue(${item.area}, ${roleStr})`;
    }
    case 'owns_all':
      return `owns_all(${item.area})`;
    case 'pattern':
      return escapeString(item.pattern);
  }
}

function formatReproEntry(entry: ReproEntry): string {
  const target =
    entry.target.kind === 'spec' ? 'spec' : entry.target.kind === 'binds' ? 'binds' : `adapter(${escapeString(entry.target.adapterId)})`;
  if (entry.kind === 'law') {
    return `    law ${entry.area}::${entry.lawName} witness ${escapeString(entry.witnessPath)} on ${target}`;
  }
  return `    example ${entry.area}::${escapeString(entry.exampleName)} on ${target}`;
}

/** Formats a parsed `.task.canon` contract AST into canonical 2-space indented syntax. */
export function formatTaskContract(ast: TaskContractFile): string {
  const lines: string[] = [];
  lines.push(`canon task ${ast.version.major}.${ast.version.minor}`);
  lines.push('');
  lines.push(`task ${ast.mode} ${escapeString(ast.title)} {`);
  lines.push(`  base: ${escapeString(ast.base)}`);
  if (ast.phase !== undefined) {
    lines.push(`  phase: ${ast.phase}`);
  }
  if (ast.blindSpecReads === true) {
    lines.push('  blind_spec_reads: true');
  }
  if (ast.decision !== undefined) {
    lines.push(`  decision: ${escapeString(ast.decision)}`);
  }

  const hasScope = ast.scope.allowSpecExplicit || ast.scope.allowSpec.length > 0 || ast.scope.allowCode.length > 0;
  if (hasScope) {
    lines.push('');
    lines.push('  scope {');
    if (ast.scope.allowSpecExplicit || ast.scope.allowSpec.length > 0) {
      lines.push(`    allow_spec: [${ast.scope.allowSpec.map(formatAllowSpecItem).join(', ')}]`);
    }
    lines.push(`    allow_code: [${ast.scope.allowCode.map(formatAllowCodeItem).join(', ')}]`);
    lines.push('  }');
  }

  if (ast.repro.length > 0) {
    lines.push('');
    lines.push('  repro {');
    for (const entry of ast.repro) {
      lines.push(formatReproEntry(entry));
    }
    lines.push('  }');
  }

  const ed = ast.expectDiff;
  const edLines: string[] = [];
  if (ed.mustModify.length > 0) {
    edLines.push(`    must_modify: [${ed.mustModify.map(formatSymbolRef).join(', ')}]`);
  }
  if (ed.mustAdd.length > 0) {
    edLines.push(`    must_add: [${ed.mustAdd.map(formatSymbolRef).join(', ')}]`);
  }
  if (ed.mustReuse.length > 0) {
    edLines.push(`    must_reuse: [${ed.mustReuse.map(formatSymbolRef).join(', ')}]`);
  }
  if (!ed.preserveLaws) edLines.push('    preserve_laws: false');
  if (!ed.preserveInvariants) edLines.push('    preserve_invariants: false');
  if (!ed.preserveExamples) edLines.push('    preserve_examples: false');
  if (!ed.noWildcardAbsorptions) edLines.push('    no_wildcard_absorptions: false');
  if (!ed.forbidReimplementation) edLines.push('    forbid_reimplementation: false');
  if (ed.allowWeaken.length > 0) {
    edLines.push(`    allow_weaken: [${ed.allowWeaken.map(formatSymbolRef).join(', ')}]`);
  }
  if (edLines.length > 0) {
    lines.push('');
    lines.push('  expect_diff {');
    lines.push(...edLines);
    lines.push('  }');
  }

  const verifyLines: string[] = [];
  if (ast.verify.areas !== undefined) {
    verifyLines.push(`    areas: [${ast.verify.areas.join(', ')}]`);
  }
  if (ast.verify.concurrency) {
    verifyLines.push('    concurrency: true');
  }
  if (ast.verify.draft === true) {
    verifyLines.push('    draft: true');
  }
  if (ast.verify.allowHoles === true) {
    verifyLines.push('    allow_holes: true');
  }
  if (verifyLines.length > 0) {
    lines.push('');
    lines.push('  verify {');
    lines.push(...verifyLines);
    lines.push('  }');
  }
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}
