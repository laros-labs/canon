import { execFileSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = fileURLToPath(new URL('./wire/', import.meta.url));

export function wireCases(views) {
  const cases = [];
  for (const [producer, outputs] of Object.entries(views)) {
    for (const [name, wire] of Object.entries(outputs)) {
      const type = name.startsWith('account_') ? 'PublicAccount' : 'PublicBundle';
      cases.push({ name: producer + '.' + name, type, wire, valid: true });
    }
    const a = outputs.account_guest1;
    const b = outputs.bundle_guest1;
    const { account_id, ...withoutId } = a;
    for (const [name, wire] of Object.entries({
      invalid_hex: { ...a, digest: 'zzzz' },
      missing_id: withoutId,
      invalid_tier: { ...a, tier: 'superuser' },
      invalid_option: { ...a, secretNote: { tag: 'unexpected' } },
    })) cases.push({ name: producer + '.' + name, type: 'PublicAccount', wire, valid: false });
    cases.push({ name: producer + '.child', type: 'PublicBundle', wire: { ...b, child: null }, valid: false });
  }
  return cases;
}

export function verifyWire(python, schemaDir, rustDir, views) {
  const cases = wireCases(views);
  const input = JSON.stringify(cases);
  execFileSync(python, [join(fixtures, 'schema.py'), join(schemaDir, 'vault_views.schema.json')], { input });
  for (const file of ['Cargo.toml', 'Cargo.lock', 'main.rs']) {
    copyFileSync(join(fixtures, file), join(rustDir, file));
  }
  execFileSync('cargo', ['run', '--quiet', '--locked', '--offline'], { cwd: rustDir, input });
  return { draft202012: cases.length, serde: cases.length };
}
