import { escapeString } from '../formatter/comments.ts';
import type {
  AllowCodeItem,
  AllowSpecItem,
  ReproEntry,
  TaskContractFile,
  TaskSymbolRef,
} from './types.ts';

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
  return item.kind === 'owns' ? `owns(${item.area})` : escapeString(item.pattern);
}

function formatReproEntry(entry: ReproEntry): string {
  const target =
    entry.target.kind === 'spec'
      ? 'spec'
      : entry.target.kind === 'binds'
        ? 'binds'
        : `adapter(${escapeString(entry.target.adapterId)})`;
  return `    example ${entry.area}::${escapeString(entry.exampleName)} on ${target}`;
}

/** Formats a parsed `.task.canon` contract AST into canonical 2-space indented syntax. */
export function formatTaskContract(ast: TaskContractFile): string {
  const lines: string[] = [];
  lines.push(`canon task ${ast.version.major}.${ast.version.minor}`);
  lines.push('');
  lines.push(`task ${ast.mode} ${escapeString(ast.title)} {`);
  lines.push(`  base: ${escapeString(ast.base)}`);
  if (ast.decision !== undefined) {
    lines.push(`  decision: ${escapeString(ast.decision)}`);
  }

  const hasScope =
    ast.scope.allowSpecExplicit ||
    ast.scope.allowSpec.length > 0 ||
    ast.scope.allowCode.length > 0;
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
  lines.push('');
  lines.push('  expect_diff {');
  if (ed.mustModify.length > 0) {
    lines.push(`    must_modify: [${ed.mustModify.map(formatSymbolRef).join(', ')}]`);
  }
  if (ed.mustAdd.length > 0) {
    lines.push(`    must_add: [${ed.mustAdd.map(formatSymbolRef).join(', ')}]`);
  }
  if (ed.mustReuse.length > 0) {
    lines.push(`    must_reuse: [${ed.mustReuse.map(formatSymbolRef).join(', ')}]`);
  }
  lines.push(`    preserve_laws: ${ed.preserveLaws}`);
  lines.push(`    preserve_invariants: ${ed.preserveInvariants}`);
  lines.push(`    preserve_examples: ${ed.preserveExamples}`);
  lines.push(`    no_wildcard_absorptions: ${ed.noWildcardAbsorptions}`);
  lines.push(`    forbid_reimplementation: ${ed.forbidReimplementation}`);
  lines.push(`    allow_weaken: [${ed.allowWeaken.map(formatSymbolRef).join(', ')}]`);
  lines.push('  }');

  lines.push('');
  lines.push('  verify {');
  if (ast.verify.areas !== undefined) {
    lines.push(`    areas: [${ast.verify.areas.join(', ')}]`);
  }
  lines.push(`    concurrency: ${ast.verify.concurrency}`);
  if (ast.verify.draft === true) {
    lines.push('    draft: true');
  }
  if (ast.verify.allowHoles === true) {
    lines.push('    allow_holes: true');
  }
  lines.push('  }');
  lines.push('}');
  lines.push('');
  return lines.join('\n');
}
