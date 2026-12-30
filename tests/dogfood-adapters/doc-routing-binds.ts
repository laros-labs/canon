import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  DocLangChoice,
  DocRoutingLayout,
  PackageToolchainKind,
} from '../../src/cli/canon_cli_workspace.types.canon.ts';
import { resolveAreaDocLang, selectAreaDocOutSource } from '../../src/cli/canon_cli_workspace.rules.canon.ts';
import { CLI_DOC_ROUTING_POLICY, collectWorkspaceToolchainFiles } from '../../src/cli/doc-routing-fs.ts';
import { checkProgram } from '../../src/core/checker.ts';
import { parseManifestCodegenConfig } from '../../src/core/config-codegen.ts';
import { buildWorkspaceToolchainSnapshot, resolveAreaDocPlan } from '../../src/core/doc-routing.ts';
import { buildEmitterProgramBundle } from '../../src/core/emitter.ts';
import { parse } from '../../src/core/parser.ts';
import { jsFamilyEmitter } from '../../src/targets/js/family.ts';
import { ROOT, withTempWorkspace } from './probe-helpers.ts';

const EXPECTED_LANG: Readonly<Record<PackageToolchainKind, 'ts' | 'js' | 'python' | 'rust'>> = {
  pkg_tool_cargo_rust: 'rust',
  pkg_tool_pyproject_python: 'python',
  pkg_tool_tsconfig_ts: 'ts',
  pkg_tool_js_package: 'js',
  pkg_tool_none: 'ts',
};

const EXPECTED_LANG_ENUM: Readonly<Record<PackageToolchainKind, DocLangChoice>> = {
  pkg_tool_cargo_rust: 'lang_choice_rust',
  pkg_tool_pyproject_python: 'lang_choice_python',
  pkg_tool_tsconfig_ts: 'lang_choice_ts',
  pkg_tool_js_package: 'lang_choice_js',
  pkg_tool_none: 'lang_choice_ts',
};

const cache = new Map<string, boolean>();
let jsSmokeChecked = false;

function verifyJsEmitterSmoke(): boolean {
  if (jsSmokeChecked) return true;
  const spec = `canon 1.0\narea calc\npub rule add_one(x: Int) -> Int because "Adds one." = x + 1\n`;
  const parsed = parse(spec, 'calc.canon');
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) return false;
  const checked = checkProgram([{ file: 'calc.canon', ast: parsed.ast }], {});
  if (checked.diagnostics.some(d => d.severity === 'error')) return false;
  const files = jsFamilyEmitter.emitProgram!({
    bundle: buildEmitterProgramBundle(checked.program),
    options: { codegen: { runtime: 'shared', exports: 'pub_only' } },
  });
  const rulesFile = files.find(f => f.path.endsWith('calc.rules.canon.js'));
  if (rulesFile === undefined) return false;
  if (!rulesFile.content.includes('@param') || !rulesFile.content.includes('@returns')) return false;
  if (!rulesFile.content.includes('./_runtime.canon.js')) return false;
  const jsEmitterSrc = readFileSync(join(ROOT, 'src/targets/js/emitter.ts'), 'utf8');
  if (/from\s+['"]typescript['"]/.test(jsEmitterSrc)) return false;
  jsSmokeChecked = true;
  return true;
}

/** Live conformance probe for `canon_cli_workspace::live_doc_routing_and_js_ok`. */
export function liveDocRoutingAndJsOk(tool: PackageToolchainKind, layout: DocRoutingLayout): boolean {
  const key = `${tool}|${layout}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const pkgFiles: Record<string, string> = {};
  if (tool === 'pkg_tool_cargo_rust') {
    pkgFiles['packages/svc/Cargo.toml'] = '[package]\nname = "svc"\nversion = "0.1.0"\n';
  } else if (tool === 'pkg_tool_pyproject_python') {
    pkgFiles['packages/svc/pyproject.toml'] = '[project]\nname = "svc"\nversion = "0.1.0"\n';
  } else if (tool === 'pkg_tool_tsconfig_ts') {
    pkgFiles['packages/svc/package.json'] = '{"name":"@ws/svc"}';
    pkgFiles['packages/svc/tsconfig.json'] = '{}';
  } else if (tool === 'pkg_tool_js_package') {
    pkgFiles['packages/svc/package.json'] = '{"name":"@ws/svc"}';
    pkgFiles['packages/svc/jsconfig.json'] = '{}';
  }

  const spec = `canon 1.0\narea svc\n  owns code "packages/svc/src/"\npub rule id(x: Int) -> Int because "Id." = x\n`;
  const parsed = parse(spec, 'svc.canon');
  if (parsed.ast === null) return false;
  const checked = checkProgram([{ file: 'svc.canon', ast: parsed.ast }], {});
  const area = checked.program.areas.get('svc');
  if (area === undefined) return false;

  const ok = withTempWorkspace('doc-routing-bind', pkgFiles, dir => {
    const discovered = collectWorkspaceToolchainFiles(dir);
    const snapshot = buildWorkspaceToolchainSnapshot(discovered);
    const hasPkg = tool !== 'pkg_tool_none';
    const layoutStr = layout === 'doc_layout_package' ? 'package' : 'repo';
    const mdCfg = parseManifestCodegenConfig({
      markdown: { layout: layoutStr, audience: 'dev', package_docs_dir: 'docs' },
    });
    const plan = resolveAreaDocPlan(area, checked.program, {
      codegen: mdCfg,
      projectDefaultTarget: 'ts',
      genDir: 'gen',
      toolchain: snapshot,
      policy: CLI_DOC_ROUTING_POLICY,
    });
    const expectedLang = EXPECTED_LANG[tool];
    const expectedLangChoice = EXPECTED_LANG_ENUM[tool];
    const expectedSource = selectAreaDocOutSource(false, false, layout, false, hasPkg, true, false);
    const specLang = resolveAreaDocLang(null, null, tool, 'lang_choice_ts');
    if (plan.targetLang !== expectedLang) return false;
    if (specLang !== expectedLangChoice) return false;
    if (plan.devSource !== expectedSource) return false;
    if (layout === 'doc_layout_package' && hasPkg && plan.devPath !== 'packages/svc/docs/svc.md') return false;
    if ((layout === 'doc_layout_repo' || !hasPkg) && plan.devPath !== 'gen/svc.md') return false;
    return verifyJsEmitterSmoke();
  });

  cache.set(key, ok);
  return ok;
}
