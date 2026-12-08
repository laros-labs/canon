import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  extractFunctionSkeletons,
  findSimilarFunctionPairs,
} from '../src/targets/ts/ast-skeleton.ts';

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('TS AST skeleton consolidation profiler', () => {
  test('detects renamed/reformatted clones at 1.0 similarity while ignoring type annotations and nested closures', () => {
    const sourceA = `
      export function sumEvenPositive(nums: readonly number[]): number {
        let total = 0;
        const inner = (x: number): boolean => x > 0 && x % 2 === 0;
        for (const n of nums) {
          if (inner(n)) {
            total += n;
          }
        }
        return total;
      }
    `;
    const sourceB = `
      export function accumulateAllowed(items: string[]): string {
        let out = 0;
        const check = (v: unknown): boolean => (v as number) > 0 && (v as number) % 2 === 0;
        for (const item of items) {
          if (check(item)) {
            out += Number(item);
          }
        }
        return String(out);
      }
    `;
    const sourceCloned = `
      export function addPositiveEvens(values: readonly bigint[]): number {
        let acc = 0;
        const pred = (y: bigint): boolean => y > 0 && y % 2 === 0;
        for (const val of values) {
          if (pred(val)) {
            acc += val;
          }
        }
        return acc;
      }
    `;

    const skels = [
      ...extractFunctionSkeletons('a.ts', sourceA, 20),
      ...extractFunctionSkeletons('b.ts', sourceB, 20),
      ...extractFunctionSkeletons('c.ts', sourceCloned, 20),
    ];

    const exact = findSimilarFunctionPairs(skels, { minNodes: 20, minSimilarity: 1.0 });
    expect(exact.length).toBe(1);
    expect(new Set([exact[0]!.a.name, exact[0]!.b.name])).toEqual(
      new Set(['sumEvenPositive', 'addPositiveEvens']),
    );

    // Outer function and its nested closure must not false-match each other.
    const selfPairs = findSimilarFunctionPairs(skels, { minNodes: 10, minSimilarity: 0.5 })
      .filter((p) => p.a.file === p.b.file);
    expect(selfPairs).toEqual([]);
  });

  test('repo-wide guardrail: zero accidental 100% AST-identical clones >= 50 nodes in src/', () => {
    const srcRoot = path.resolve(import.meta.dir, '..', 'src');
    const files = walkTsFiles(srcRoot).sort();
    const skels = files.flatMap((f) =>
      extractFunctionSkeletons(path.relative(path.resolve(import.meta.dir, '..'), f), fs.readFileSync(f, 'utf8'), 50),
    );
    const exactClones = findSimilarFunctionPairs(skels, {
      minNodes: 50,
      minSimilarity: 1.0,
    });

    const allowlist = new Set(['visitIrPat|visitPattern', 'visitPattern|visitIrPat']);
    const unexpected = exactClones.filter((p) => !allowlist.has(`${p.a.name}|${p.b.name}`));
    expect(unexpected).toEqual([]);
  });
});
