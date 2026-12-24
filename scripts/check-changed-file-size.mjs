#!/usr/bin/env node
/**
 * Checks that all added/modified `src/**\/*.ts` files stay at or below a line cap.
 *
 * Portable across Node 22+ and Bun (uses only `node:*` built-ins).
 * Line counting matches POSIX `wc -l` (counts `\n` characters).
 *
 * Usage:
 *   node scripts/check-changed-file-size.mjs [--base <ref>] [--max <n>] [--files <f1,f2>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function parseArgs(argv) {
  let base;
  let max = 400;
  let files;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') {
      base = argv[++i];
      if (!base) throw new Error('Missing value for --base');
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length);
    } else if (arg === '--max') {
      const raw = argv[++i];
      max = Number(raw);
      if (!Number.isInteger(max) || max <= 0) throw new Error(`Invalid --max value: ${raw}`);
    } else if (arg.startsWith('--max=')) {
      const raw = arg.slice('--max='.length);
      max = Number(raw);
      if (!Number.isInteger(max) || max <= 0) throw new Error(`Invalid --max value: ${raw}`);
    } else if (arg === '--files') {
      const raw = argv[++i];
      if (raw === undefined) throw new Error('Missing value for --files');
      files = raw
        .split(',')
        .map(f => f.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--files=')) {
      files = arg
        .slice('--files='.length)
        .split(',')
        .map(f => f.trim())
        .filter(Boolean);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/check-changed-file-size.mjs [--base <ref>] [--max <n>] [--files <f1,f2>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { base, max, files };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitRefExists(ref) {
  try {
    execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}

function resolveBaseRef(requested) {
  if (requested) return requested;
  if (gitRefExists('origin/main')) return 'origin/main';
  if (gitRefExists('HEAD~1')) return 'HEAD~1';
  return 'HEAD';
}

function normalizePath(filePath) {
  let cleaned = filePath.trim().replaceAll('\\', '/');
  if (cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1);
  }
  return cleaned.replace(/^\.\//, '');
}

function collectChangedFiles(baseRef) {
  const seen = new Set();

  // 1. Committed changes in <base>...HEAD
  if (gitRefExists(baseRef)) {
    const diffOut = git(['diff', '--name-only', '--diff-filter=AM', `${baseRef}...HEAD`]);
    for (const line of diffOut.split(/\r?\n/)) {
      const p = normalizePath(line);
      if (p) seen.add(p);
    }
  }

  // 2. Uncommitted tracked and untracked changes
  const statusOut = git(['status', '--porcelain']);
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const status = rawLine.slice(0, 2);
    // Skip deleted files
    if (status.includes('D') && !status.includes('A') && !status.includes('M') && !status.includes('R')) {
      continue;
    }
    let rest = rawLine.slice(3);
    // Handle renames: `old -> new`
    const arrowIdx = rest.indexOf(' -> ');
    if (arrowIdx !== -1) {
      rest = rest.slice(arrowIdx + 4);
    }
    const p = normalizePath(rest);
    if (p) seen.add(p);
  }

  return [...seen].filter(p => /^src\/.*\.ts$/.test(p)).sort();
}

/** Counts newline characters, matching POSIX `wc -l`. */
function countLines(filePath) {
  const buf = readFileSync(filePath);
  let count = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) count += 1;
  }
  return count;
}

function main() {
  const { base, max, files } = parseArgs(process.argv.slice(2));
  const candidates =
    files !== undefined
      ? [...new Set(files.map(normalizePath).filter(p => /^src\/.*\.ts$/.test(p)))].sort()
      : collectChangedFiles(resolveBaseRef(base));

  const violations = [];
  let checked = 0;

  for (const relPath of candidates) {
    const absPath = resolve(process.cwd(), relPath);
    if (!existsSync(absPath)) continue;
    const lines = countLines(absPath);
    checked += 1;
    if (lines > max) {
      violations.push({ relPath, lines });
    }
  }

  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`${v.lines} > ${max}: ${v.relPath}`);
    }
    process.exit(1);
  }

  console.log(`check-changed-file-size: ok (${checked} changed src/**/*.ts file(s) <= ${max} lines)`);
}

main();
