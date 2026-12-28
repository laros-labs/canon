// Exercise the real CLI and compiler in a throwaway tree. Only the expected
// semantic diagnostic counts as a kill. Compilation errors fail this check.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(source, '../..');
// Match Node's resolved entry URL even when macOS exposes /private/var via /var.
const temp = mkdtempSync(join(realpathSync(tmpdir()), 'canon-mutations-'));
const runner = join(temp, 'examples/polyglot-matrix/run-matrix.mjs');

function mutate(path, needle, replacement) {
  const clean = readFileSync(path, 'utf8');
  assert.equal(clean.split(needle).length, 2, `Update mutation site in ${path}`);
  writeFileSync(path, clean.replace(needle, replacement));
  return () => writeFileSync(path, clean);
}

function exercise(label, expected) {
  const run = spawnSync(process.execPath, [runner], { cwd: temp, encoding: 'utf8' });
  assert.equal(run.status, expected.length ? 1 : 0, label + ': ' + (run.stderr || run.stdout));
  const result = JSON.parse(run.stdout);
  assert.equal(result.pairs.length, 9);
  assert.ok(result.pairs.every(p => p.ok), 'Mutation must reach the semantic checks');
  for (const prefix of expected) {
    assert.ok(result.failures.some(message => message.startsWith(prefix)), JSON.stringify(result.failures));
  }
  console.log(label + ': ' + (result.failures[0] ?? 'clean'));
}

try {
  cpSync(join(root, 'src'), join(temp, 'src'), { recursive: true });
  cpSync(join(root, 'package.json'), join(temp, 'package.json'));
  symlinkSync(join(root, 'node_modules'), join(temp, 'node_modules'), 'dir');
  cpSync(source, join(temp, 'examples/polyglot-matrix'), { recursive: true });
  exercise('Baseline', []);

  const restore = mutate(join(temp, 'src/core/ir/lower.ts'),
    'lowerExpr(decl.body.expr, ctx, returnType)',
    `lowerExpr(rName === 'authorize_event' && decl.body.expr.kind === 'binary' && decl.body.expr.op === 'and'
      ? { ...decl.body.expr, op: 'or' } : decl.body.expr, ctx, returnType)`);
  exercise('Shared lowering AND to OR', ['ts', 'python', 'rust'].map(id => id + '.pure.auth_guest_no:'));
  restore();

  // Patch generated code just after generation, before the real drivers compile it.
  for (const [id, file, from, to, failure] of [
    ['ts', 'vault_policy.rules.gen.ts', 'return fn_shared_wire__can_read_tier(v_viewer, v_required) &&',
      'return fn_shared_wire__can_read_tier(v_viewer, v_required) ||', 'ts.pure.auth_guest_no:'],
    ['rust', 'vault_ledger.store.canon.rs', 'self.rollback_tx(batch);', 'self.commit_tx(batch)?;', 'rust.store_rollback:'],
  ]) {
    const site = 'd.generate(od, configPath);';
    const reset = mutate(runner, site, `${site}
      if (d.id === '${id}') {
        const path = join(od, '${file}');
        const original = readFileSync(path, 'utf8');
        if (original.split('${from}').length !== 2) throw Error('Update mutation site: ' + path);
        writeFileSync(path, original.replace('${from}', '${to}'));
      }`);
    exercise(file, [failure]);
    reset();
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
