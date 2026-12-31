import type { WorkflowDecl, WorkflowStmt } from '../ast.ts';
import type { CommentCursor } from './comments.ts';
import { formatExpr, formatParams, formatTypeExpr } from './expr.ts';
import { formatPattern } from './patterns.ts';

function formatWorkflowStepTarget(stmt: Extract<WorkflowStmt, { readonly kind: 'wf_step' }>): string {
  const segs = stmt.target.segments.map(s => s.name);
  if (stmt.portOpDot === true && segs.length >= 2) {
    const op = segs[segs.length - 1]!;
    const prefix = segs.slice(0, -1).join('::');
    return `${prefix}.${op}`;
  }
  return segs.join('::');
}

function formatWorkflowStmts(stmts: readonly WorkflowStmt[], indent: string, cc: CommentCursor): string[] {
  const lines: string[] = [];
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case 'wf_let': {
        const ty = stmt.type !== undefined ? `: ${formatTypeExpr(stmt.type)}` : '';
        lines.push(`${indent}let ${stmt.name.name}${ty} = ${formatExpr(stmt.value, indent, cc)}`);
        break;
      }
      case 'wf_step': {
        const bind = stmt.bind !== undefined ? `${stmt.bind.name} = ` : '';
        const target = formatWorkflowStepTarget(stmt);
        const args = stmt.args.map(a => formatExpr(a, indent, cc)).join(', ');
        lines.push(`${indent}step ${bind}${target}(${args})`);
        break;
      }
      case 'wf_if': {
        lines.push(`${indent}if ${formatExpr(stmt.cond, indent, cc)} {`);
        lines.push(...formatWorkflowStmts(stmt.thenStmts, `${indent}  `, cc));
        if (stmt.elseStmts.length > 0) {
          lines.push(`${indent}} else {`);
          lines.push(...formatWorkflowStmts(stmt.elseStmts, `${indent}  `, cc));
        }
        lines.push(`${indent}}`);
        break;
      }
      case 'wf_step_sleep':
        lines.push(`${indent}step sleep(${formatExpr(stmt.duration, indent, cc)})`);
        break;
      case 'wf_for': {
        lines.push(`${indent}for ${stmt.binder.name} in ${formatExpr(stmt.iter, indent, cc)} limit ${formatExpr(stmt.limit, indent, cc)} {`);
        lines.push(...formatWorkflowStmts(stmt.body, `${indent}  `, cc));
        lines.push(`${indent}}`);
        break;
      }
      case 'wf_match': {
        const bp = stmt.byPriority === true ? 'by priority ' : '';
        lines.push(`${indent}match ${bp}${formatExpr(stmt.scrutinee, indent, cc)} {`);
        for (const arm of stmt.arms) {
          const pat = formatPattern(arm.pattern);
          const single = arm.stmts.length === 1 ? arm.stmts[0]! : undefined;
          const isBlock = single === undefined || single.kind === 'wf_if' || single.kind === 'wf_match' || single.kind === 'wf_for';
          if (!isBlock) {
            const inner = formatWorkflowStmts([single], '', cc)[0]!.trim();
            lines.push(`${indent}  | ${pat} => ${inner}`);
          } else {
            lines.push(`${indent}  | ${pat} => {`);
            lines.push(...formatWorkflowStmts(arm.stmts, `${indent}    `, cc));
            lines.push(`${indent}  }`);
          }
        }
        lines.push(`${indent}}`);
        break;
      }
      case 'wf_return':
        lines.push(`${indent}return ${formatExpr(stmt.value, indent, cc)}`);
        break;
      case 'wf_invalid_mutation':
        lines.push(`${indent}// invalid workflow mutation: ${stmt.detail}`);
        break;
    }
  }
  return lines;
}

export function formatWorkflowDecl(decl: WorkflowDecl, cc: CommentCursor): string {
  const lines: string[] = [];
  lines.push(`workflow ${decl.name.name}(${formatParams(decl.params)}) -> ${formatTypeExpr(decl.returnType)}`);
  for (const req of decl.requires) {
    lines.push(`  requires ${formatExpr(req, '  ', cc)}`);
  }
  for (const ref of decl.refuses) {
    const rDec =
      ref.decisions !== undefined && ref.decisions.length > 0
        ? ` [${ref.decisions.map(d => JSON.stringify(d.value)).join(', ')}]`
        : '';
    lines.push(
      `  refuse when ${formatExpr(ref.condition, '  ', cc)} with ${formatExpr(ref.errorExpr, '  ', cc)} because ${JSON.stringify(ref.because.value)}${rDec}`,
    );
  }
  for (const ens of decl.ensures) {
    const binder = ens.binder !== undefined ? `${ens.binder.name} => ` : '';
    lines.push(`  ensures ${binder}${formatExpr(ens.expr, '  ', cc)}`);
  }
  const decSuffix =
    decl.decisions !== undefined && decl.decisions.length > 0
      ? ` [${decl.decisions.map(d => JSON.stringify(d.value)).join(', ')}]`
      : '';
  lines.push(`  because ${JSON.stringify(decl.because.value)}${decSuffix}`);
  lines.push('{');
  lines.push(...formatWorkflowStmts(decl.body, '  ', cc));
  lines.push('}');
  return lines.join('\n');
}
