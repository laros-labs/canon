import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkProgram, parse } from '../src/core/index.ts';
import { checkView2SafetyPair } from '../src/core/runtime/view-safety.ts';
import { generateJsonSchemaForArea } from '../src/targets/json-schema/emitter.ts';

function checkSpec(src: string, file = 'views_demo.canon') {
  const p = parse(src, file, { checkFileName: false });
  if (!p.ast || p.diagnostics.some(d => d.severity === 'error')) {
    return { program: null, diags: p.diagnostics };
  }
  const c = checkProgram([{ file, ast: p.ast }]);
  return { program: c.program, diags: [...p.diagnostics, ...c.diagnostics] };
}

describe('Canon 0.10.0 policy-gated views, static taint, declassify, and 2-safety', () => {
  test('enforces E320/E341/E342 partition rules and E343 static taint rules including inside some(...)', () => {
    const base = `canon 0.10\narea vd\nentity User {\n  key id: String\n  email: String\n  ssn: String\n  ghost rev: Int = 0\n}\n`;

    // E320 ghost field in view
    const g = checkSpec(`${base}pub view V of User because "g" {\n  keep id, email\n  drop ssn\n  keep rev\n}\n`);
    expect(g.diags.some(d => d.code === 'E320')).toBe(true);

    // E341 omitted non-ghost field
    const om = checkSpec(`${base}pub view V of User because "o" {\n  keep id\n  drop ssn\n}\n`);
    expect(om.diags.some(d => d.code === 'E341')).toBe(true);

    // E342 duplicate field
    const dup = checkSpec(`${base}pub view V of User because "d" {\n  keep id, id, email\n  drop ssn\n}\n`);
    expect(dup.diags.some(d => d.code === 'E342')).toBe(true);

    // E343 dropped field leaked inside some(...) (regression for #386)
    const dropSome = checkSpec(
      `${base}pub view V of User for (is_admin: Bool) because "t" {\n  keep id\n  redact email when is_admin => some(self.ssn) else none\n  drop ssn\n}\n`,
    );
    expect(dropSome.diags.some(d => d.code === 'E343')).toBe(true);

    // E343 redacted field in its own when guard
    const redWhen = checkSpec(
      `${base}pub view V of User for (is_admin: Bool) because "t" {\n  keep id\n  redact email when self.email != ""\n  drop ssn\n}\n`,
    );
    expect(redWhen.diags.some(d => d.code === 'E343')).toBe(true);

    // E343 redacted field in else branch
    const redElse = checkSpec(
      `${base}pub view V of User for (is_admin: Bool) because "t" {\n  keep id\n  redact email when is_admin => some(self.email) else some(self.email)\n  drop ssn\n}\n`,
    );
    expect(redElse.diags.some(d => d.code === 'E343')).toBe(true);

    // E343 declassify without because rationale
    const decNoBecause = checkSpec(
      `${base}pub view V of User for (is_admin: Bool) because "t" {\n  keep id\n  redact email when is_admin\n  drop ssn\n  compute has_email: Bool = declassify(self.email != "")\n}\n`,
    );
    expect(decNoBecause.diags.some(d => d.code === 'E343')).toBe(true);

    // E343 dropped field even inside declassify with because
    const decDrop = checkSpec(
      `${base}pub view V of User for (is_admin: Bool) because "t" {\n  keep id\n  redact email when is_admin\n  drop ssn\n  compute has_ssn: Bool because "bad" = declassify(self.ssn != "")\n}\n`,
    );
    expect(decDrop.diags.some(d => d.code === 'E343')).toBe(true);

    // Valid declassify with because on redacted field
    const decOk = checkSpec(
      `${base}pub view V of User for (is_admin: Bool) because "t" {\n  keep id as user_id\n  redact email when is_admin\n  drop ssn\n  compute has_email: Bool because "Presence bit only." = declassify(self.email != "")\n}\n`,
    );
    expect(decOk.diags.filter(d => d.severity === 'error')).toEqual([]);
  });

  test('checkView2SafetyPair catches tampered projections and mismatched declassify values', () => {
    expect(
      checkView2SafetyPair(
        'PublicUser',
        { user_id: 'u1', email: null, has_email: true },
        { user_id: 'u1', email: null, has_email: true },
        { guardedRedactedFields: [], leftDeclassify: [true], rightDeclassify: [true] },
      ),
    ).toBeNull();

    const leak = checkView2SafetyPair(
      'PublicUser',
      { user_id: 'u1', email: 'a@x.test', has_email: true },
      { user_id: 'u1', email: 'b@x.test', has_email: true },
      { guardedRedactedFields: [] },
    );
    expect(leak?.field).toBe('email');

    const decMismatch = checkView2SafetyPair(
      'PublicUser',
      { user_id: 'u1', email: null, has_email: true },
      { user_id: 'u1', email: null, has_email: true },
      { guardedRedactedFields: [], leftDeclassify: [true], rightDeclassify: [false] },
    );
    expect(decMismatch?.field).toBe('declassify[0]');
  });

  test('4-target codegen emits view projections, omits dropped fields, and executes cleanly', () => {
    const spec = `canon 0.10

area profile_view

entity Account {
  key id: String
  name: String
  email: String
  ssn: String
}

pub view PublicAccount of Account for (is_admin: Bool) because "Public profile projection." {
  keep id as account_id
  keep name
  redact email when is_admin
  drop ssn
  compute has_email: Bool because "Exposes email presence bit only." = declassify(self.email != "")
}

view InternalAccount of Account because "Non-pub view should not emit into JSON Schema." {
  keep id, name
  drop email, ssn
}
`;
    const checked = checkSpec(spec, 'profile_view.canon');
    expect(checked.diags.filter(d => d.severity === 'error')).toEqual([]);

    // JSON Schema includes pub view, excludes private view, omits dropped ssn
    const js = generateJsonSchemaForArea(checked.program!.areas.get('profile_view')!, checked.program!) as {
      $defs: Record<string, { properties?: Record<string, unknown> }>;
    };
    expect(js.$defs.PublicAccount).toBeDefined();
    expect(js.$defs.InternalAccount).toBeUndefined();
    expect(js.$defs.PublicAccount!.properties?.account_id).toBeDefined();
    expect(js.$defs.PublicAccount!.properties?.ssn).toBeUndefined();

    // End-to-end canon codegen across TS, Python, Rust
    const dir = mkdtempSync(join(tmpdir(), 'canon-v010-views-'));
    try {
      mkdirSync(join(dir, 'specs'), { recursive: true });
      writeFileSync(join(dir, 'specs/profile_view.canon'), spec);
      writeFileSync(
        join(dir, 'canon.toml'),
        `[project]\n[codegen.ts]\nout_dir = "gen_ts"\nfeatures = ["app", "zod"]\n[codegen.python]\nout_dir = "gen_py"\nfeatures = ["app", "pydantic"]\n[codegen.rust]\nout_dir = "gen_rs"\nfeatures = ["app", "serde"]\n`,
      );
      for (const t of ['ts', 'python', 'rust']) {
        execFileSync('bun', [join(process.cwd(), 'src/cli/bin.ts'), 'codegen', '--target', t], { cwd: dir, encoding: 'utf8' });
      }

      const tsApp = readFileSync(join(dir, 'gen_ts/profile_view.types.gen.ts'), 'utf8');
      expect(tsApp).toContain('project_PublicAccount');
      expect(tsApp.slice(tsApp.indexOf('project_PublicAccount'))).not.toContain('.ssn');

      const pyApp = readFileSync(join(dir, 'gen_py/profile_view_contract.py'), 'utf8');
      expect(pyApp).toContain('def project_public_account');
      expect(pyApp.slice(pyApp.indexOf('def project_public_account'))).not.toContain('.ssn');

      const rsApp = readFileSync(join(dir, 'gen_rs/profile_view.canon.rs'), 'utf8');
      expect(rsApp).toContain('fn project_public_account');
      expect(rsApp.slice(rsApp.indexOf('fn project_public_account'))).not.toContain('.ssn');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Stage 1 audit regressions (#429/#430): wrong-guard, wildcard, child-view subtree, nested declassify, and outside-view declassify', () => {
    const checkOne = (spec: string) => {
      const p = parse(spec, 'reg.canon', { checkFileName: false });
      return checkProgram([{ file: 'reg.canon', ast: p.ast! }]);
    };

    // Wrong-guard leak: staff guard must not authorize admin-redacted field
    const wrongGuard = checkOne(
      `canon 0.10\narea reg\nenum R = staff | admin\nrecord D { low: String, top: String }\nview V of D for (viewer: R) because "v" {\n  redact low as String? when viewer == staff => some(self.low) else none\n  redact top as String? when viewer == admin => some(self.top) else none\n  compute leak: String? = if viewer == staff then some(self.top) else none\n}\n`,
    );
    expect(wrongGuard.diagnostics.some(d => d.code === 'E343')).toBe(true);

    // Wildcard collision on let guards
    const letWildcard = checkOne(
      `canon 0.10\narea reg\nenum R = staff | admin\nrecord D { secret: String }\nview V of D for (viewer: R) because "v" {\n  redact secret as String? when (let r = viewer; r == admin) => some(self.secret) else none\n  compute leak: String? = if (let x = true; x) then some(self.secret) else none\n}\n`,
    );
    expect(letWildcard.diagnostics.some(d => d.code === 'E343')).toBe(true);

    // Child-view args[0] subtree leak
    const subtreeLeak = checkOne(
      `canon 0.10\narea reg\nenum R = staff | admin\nrecord C { x: String }\nrecord D { secret: Bool, c1: C, c2: C }\nview CV of C because "c" { keep x }\nview V of D for (viewer: R) because "v" {\n  redact secret as Bool? when viewer == admin => some(self.secret) else none\n  keep c1, c2\n  compute leak: CV = CV(if self.secret then self.c1 else self.c2)\n}\n`,
    );
    expect(subtreeLeak.diagnostics.some(d => d.code === 'E343')).toBe(true);

    // Nested declassify inside matching-guard if succeeds and populates declassifyExprs
    const nestedDec = checkOne(
      `canon 0.10\narea reg\nenum R = staff | admin\nrecord D { b: String }\nview V of D for (viewer: R) because "v" {\n  redact b as String? when viewer == staff => some(self.b) else none\n  compute summary: Bool because "Discloses non-empty." = if viewer == staff then declassify(self.b != "") else false\n}\n`,
    );
    expect(nestedDec.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(nestedDec.program!.areas.get('reg')!.views!.get('V')!.declassifyExprs?.length).toBe(1);

    // declassify outside view compute emits E343
    const outsideDec = checkOne(`canon 0.10\narea reg\npub rule sneaky(x: Int) -> Int because "nope" = declassify(x)\n`);
    expect(outsideDec.diagnostics.some(d => d.code === 'E343')).toBe(true);

    // Round 2 #438 #3: parenthesized (self) inside direct child-view projection preserves inChildViewArg
    const parenSelf = checkOne(
      `canon 0.10\narea reg\nenum R = staff | admin\nrecord Outer { a: String, b: String }\nview Inner of Outer for (viewer: R) because "i" { keep a\n drop b }\nview OuterView of Outer for (viewer: R) because "o" { keep a\n drop b\n compute inner: Inner = Inner((self), viewer) }\n`,
    );
    expect(parenSelf.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
  });
});
