/**
 * Shared `_runtime.canon.rs` assembler and tree-shaker.
 *
 * 100% `std`-only, zero external crates, Edition 2024 `#![forbid(unsafe_code)]`.
 */

import { emitRustPreamble } from './preamble.ts';
import { RUST_BYTES_RUNTIME_BLOCKS } from './runtime-bytes.ts';
import { RUST_I256_RUNTIME_BLOCKS } from './runtime-i256.ts';
import { RUST_DECIMAL_RUNTIME_BLOCKS } from './runtime-decimal.ts';
import { RUST_WIRE_RUNTIME_BLOCKS } from './runtime-wire.ts';
import { RUST_WIRE_JSON_RUNTIME_BLOCKS } from './runtime-wire-json.ts';

export interface RuntimeHelperSpec {
  readonly name: string;
  readonly deps: readonly string[];
  readonly lines: readonly string[];
}

const CORE_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  {
    name: 'CanonInt',
    deps: [],
    lines: [
      'pub type CanonInt = i64;',
      'pub type CanonBigInt = i128;',
    ],
  },
  {
    name: 'DecodeError',
    deps: [],
    lines: [
      '/// Structured decode/validation error with JSON-pointer-like path and stable code.',
      '#[derive(Debug, Clone, PartialEq, Eq)]',
      'pub struct DecodeError {',
      '    pub path: String,',
      '    pub code: &\'static str,',
      '    pub message: String,',
      '}',
      '',
      'impl DecodeError {',
      '    pub fn new(path: impl Into<String>, code: &\'static str, message: impl Into<String>) -> Self {',
      '        Self { path: path.into(), code, message: message.into() }',
      '    }',
      '    pub fn with_path(mut self, path: impl Into<String>) -> Self {',
      '        self.path = path.into();',
      '        self',
      '    }',
      '}',
      '',
      'impl fmt::Display for DecodeError {',
      '    fn fmt(&self, f: &mut fmt::Formatter<\'_>) -> fmt::Result {',
      '        write!(f, "{}: [{}] {}", self.path, self.code, self.message)',
      '    }',
      '}',
      'impl std::error::Error for DecodeError {}',
    ],
  },
  {
    name: 'DecodeResult',
    deps: ['DecodeError'],
    lines: ['pub type DecodeResult<T> = Result<T, DecodeError>;'],
  },
  {
    name: 'CanonRng',
    deps: [],
    lines: [
      '/// Deterministic SplitMix64 PRNG for zero-dep `std`-only oracle property testing.',
      '#[derive(Debug, Clone, Copy)]',
      'pub struct CanonRng { state: u64 }',
      '',
      'impl CanonRng {',
      '    pub fn seeded(seed: u64) -> Self { Self { state: seed } }',
      '    pub fn next_u64(&mut self) -> u64 {',
      '        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);',
      '        let mut z = self.state;',
      '        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);',
      '        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);',
      '        z ^ (z >> 31)',
      '    }',
      '    pub fn next_bool(&mut self) -> bool { (self.next_u64() & 1) == 1 }',
      '    pub fn next_range(&mut self, upper: usize) -> usize {',
      '        if upper == 0 { 0 } else { (self.next_u64() as usize) % upper }',
      '    }',
      '    pub fn next_i64_range(&mut self, lo: i64, hi: i64) -> i64 {',
      '        if lo >= hi { return lo; }',
      '        let span = (hi as i128 - lo as i128 + 1) as u128;',
      '        let off = (self.next_u64() as u128) % span;',
      '        (lo as i128 + off as i128) as i64',
      '    }',
      '}',
    ],
  },
  {
    name: 'canon_slice_str',
    deps: [],
    lines: [
      '/// Clamped Unicode scalar value (code-point) string slice `[lo, hi)`.',
      'pub fn canon_slice_str(s: &str, start: i128, end: i128) -> String {',
      '    let chars: Vec<char> = s.chars().collect();',
      '    let n = chars.len() as i128;',
      '    let lo = start.clamp(0, n);',
      '    let hi = end.clamp(lo, n);',
      '    chars[lo as usize..hi as usize].iter().collect()',
      '}',
    ],
  },
  {
    name: 'canon_index_of_str',
    deps: [],
    lines: [
      '/// Unicode scalar value (code-point) substring search starting at `max(0, from_cp)`.',
      'pub fn canon_index_of_str(s: &str, sub: &str, from_cp: i128) -> Option<i128> {',
      '    let chars: Vec<char> = s.chars().collect();',
      '    let n = chars.len() as i128;',
      '    let start = if from_cp < 0 { 0 } else { from_cp };',
      '    if start > n {',
      '        return None;',
      '    }',
      '    if sub.is_empty() {',
      '        return Some(start);',
      '    }',
      '    let sub_chars: Vec<char> = sub.chars().collect();',
      '    let m = sub_chars.len();',
      '    let start_u = start as usize;',
      '    if m > chars.len() - start_u {',
      '        return None;',
      '    }',
      '    for i in start_u..=(chars.len() - m) {',
      '        if chars[i..i + m] == sub_chars[..] {',
      '            return Some(i as i128);',
      '        }',
      '    }',
      '    None',
      '}',
    ],
  },
];

export const ALL_RUST_RUNTIME_BLOCKS: readonly RuntimeHelperSpec[] = [
  ...CORE_RUNTIME_BLOCKS,
  ...RUST_BYTES_RUNTIME_BLOCKS,
  ...RUST_I256_RUNTIME_BLOCKS,
  ...RUST_DECIMAL_RUNTIME_BLOCKS,
  ...RUST_WIRE_RUNTIME_BLOCKS,
  ...RUST_WIRE_JSON_RUNTIME_BLOCKS,
];

/** Transitive dependency closure for requested runtime helper names. */
export function resolveRuntimeBlockClosure(
  requested: ReadonlySet<string>,
  skipShake = false,
): readonly RuntimeHelperSpec[] {
  if (skipShake || requested.size === 0) return ALL_RUST_RUNTIME_BLOCKS;
  const byName = new Map(ALL_RUST_RUNTIME_BLOCKS.map(b => [b.name, b]));
  const needed = new Set<string>();
  const stack = [...requested];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (needed.has(cur)) continue;
    const spec = byName.get(cur);
    if (!spec) continue;
    needed.add(cur);
    for (const dep of spec.deps) {
      if (!needed.has(dep)) stack.push(dep);
    }
  }
  return ALL_RUST_RUNTIME_BLOCKS.filter(b => needed.has(b.name));
}

/** Emits the complete body of runtime blocks (without file preamble). */
export function emitRustRuntimeBlocks(lines: string[], requested: ReadonlySet<string>, skipShake = false): void {
  const blocks = resolveRuntimeBlockClosure(requested, skipShake);
  for (const block of blocks) {
    lines.push(...block.lines, '');
  }
}

/** Emits a standalone `_runtime.canon.rs` file. */
export function generateRustRuntimeFile(requested?: ReadonlySet<string>, skipShake = true): string {
  const bodyLines: string[] = [];
  emitRustRuntimeBlocks(bodyLines, requested ?? new Set(), skipShake);
  const lines: string[] = [];
  emitRustPreamble(lines, {
    title: 'Canon Rust shared std-only runtime (_runtime.canon.rs)',
    bodyText: bodyLines.join('\n'),
  });
  lines.push(...bodyLines);
  return lines.join('\n');
}
