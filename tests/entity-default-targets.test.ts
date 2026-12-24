import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

test('entity defaults agree across generated oracle and app transitions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'canon-defaults-'));
  try {
    mkdirSync(join(dir, 'specs'));
    symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
    writeFileSync(join(dir, 'canon.toml'), '[project]\nspec_version = "0.8"\nspecs_dir = "specs"\n');
    writeFileSync(
      join(dir, 'specs/probe.canon'),
      `canon 0.8
area probe
rule initial() -> Bool because "Initial." = true
entity Actor bound 5 { static name: String, var active: Bool = initial(), var merged_into: Actor? = none }
action create_one(name: String) -> Actor because "Create." { let a = create Actor { name: name } return a }
action create_override(name: String) -> Actor because "Create." { let a = create Actor { name: name, active: false, merged_into: none } return a }
`,
    );
    const codegen = spawnSync(
      process.execPath,
      [join(root, 'src/cli/bin.ts'), 'codegen', '--target', 'ts,python', '--features', 'oracle,app', '--out-dir', 'gen'],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(codegen.stderr).toBe('');
    expect(codegen.status).toBe(0);
    writeFileSync(
      join(dir, 'probe.ts'),
      `import * as oracle from './gen/probe.oracle.gen.ts';
import * as app from './gen/probe.contract.gen.ts';
for (const [init, step] of [[oracle.createInitialState, oracle.stepAction], [app.createInitialProbeState, app.stepProbeAction]] as const) {
  const a = step(init(), {action:'create_one', args:{name:'a'}});
  if ('ok' in a && !a.ok) throw Error('disabled');
  const b = step(a.nextState, {action:'create_override', args:{name:'b'}});
  if ('ok' in b && !b.ok) throw Error('disabled');
  const rows = [...b.nextState.entities.Actor.values()];
  if (rows[0]?.active !== true || rows[1]?.active !== false || rows.some(x => x.merged_into !== null)) throw Error(JSON.stringify(rows));
}`,
    );
    writeFileSync(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['gen/*.ts'],
      }),
    );
    const strict = spawnSync(join(root, 'node_modules/.bin/tsc'), ['-p', join(dir, 'tsconfig.json')], { cwd: dir, encoding: 'utf8' });
    expect(strict.stdout + strict.stderr).toBe('');
    expect(strict.status).toBe(0);
    const ts = spawnSync(process.execPath, [join(dir, 'probe.ts')], { cwd: dir, encoding: 'utf8' });
    expect(ts.stderr).toBe('');
    expect(ts.status).toBe(0);
    writeFileSync(
      join(dir, 'probe.py'),
      `import sys
sys.path.insert(0, 'gen')
import probe_oracle_gen as o
import probe_contract as a
for init, step, call in [(o.create_initial_state, o.step_action, o.ActionCall), (a.create_initial_probe_state, a.step_probe_action, a.ActionInput)]:
    first = step(init(), call('create_one', {'name': 'a'}))
    second = step(first.next_state, call('create_override', {'name': 'b'}))
    rows = list(second.next_state.entities['Actor'].values())
    assert rows[0].active is True and rows[1].active is False and all(x.merged_into is None for x in rows)
`,
    );
    const py = spawnSync('python3', [join(dir, 'probe.py')], { cwd: dir, encoding: 'utf8' });
    expect(py.stderr).toBe('');
    expect(py.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
