import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeDiagnostic,
  makeSpan,
  parseCanonicalTraceJson,
  type Diagnostic,
  type WitnessFileInput,
} from '../core/index.ts';

const ZERO_SPAN = makeSpan({ line: 1, col: 1, offset: 0 }, { line: 1, col: 1, offset: 0 });

/** Recursively collects and parses all `.json` witness traces under `dirPath`. */
export function collectWitnessFiles(
  dirPath: string,
): { readonly witnesses: WitnessFileInput[] } | { readonly error: string } {
  if (!existsSync(dirPath)) {
    return { error: `Witness directory not found: "${dirPath}"` };
  }
  let st;
  try {
    st = statSync(dirPath);
  } catch (err) {
    return { error: `Cannot inspect witness directory "${dirPath}": ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!st.isDirectory()) {
    return { error: `Witness path "${dirPath}" is not a directory` };
  }
  const files: string[] = [];
  const walk = (absDir: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(absDir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.json')) files.push(full);
    }
  };
  walk(dirPath);
  const witnesses: WitnessFileInput[] = [];
  for (const filePath of files) {
    try {
      const text = readFileSync(filePath, 'utf8');
      witnesses.push({ path: filePath, trace: parseCanonicalTraceJson(text, filePath) });
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { witnesses };
}

/** Validates that `--replay-witnesses` loaded at least one witness targeting known workspace / active spec areas. */
export function validateLoadedWitnesses(
  witnesses: readonly WitnessFileInput[],
  knownWorkspaceAreas: ReadonlySet<string>,
  activeAreaNames: ReadonlySet<string>,
  witnessDir: string,
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  if (witnesses.length === 0) {
    diags.push(
      makeDiagnostic('E506', witnessDir, ZERO_SPAN, `No witness ".json" files found in "${witnessDir}".`),
    );
    return diags;
  }

  const knownAreas = [...knownWorkspaceAreas];
  let hasUnknownArea = false;
  for (const w of witnesses) {
    if (!knownWorkspaceAreas.has(w.trace.area)) {
      hasUnknownArea = true;
      diags.push(
        makeDiagnostic(
          'E506',
          w.path,
          ZERO_SPAN,
          `Witness "${w.path}" targets unknown area "${w.trace.area}". Known area(s): ${knownAreas.join(', ') || '(none)'}.`,
          { area: w.trace.area },
        ),
      );
    }
  }

  if (!hasUnknownArea && !witnesses.some((w) => activeAreaNames.has(w.trace.area))) {
    diags.push(
      makeDiagnostic(
        'E506',
        witnessDir,
        ZERO_SPAN,
        `No witness files in "${witnessDir}" matched active area(s): ${[...activeAreaNames].join(', ') || '(none)'}.`,
      ),
    );
  }

  return diags;
}
