import { describe, expect, test } from 'bun:test';
import {
  collectIdentRefs,
  extractCallExprs,
  extractMatchExprs,
  extractRustFileSkeletons,
  extractRustSkeleton,
  getBodyLineSpan,
  parseCargoToml,
  parseRustFile,
  tokenizeRust,
} from '../src/targets/rust/rs-ast/index.ts';
import type {
  RsEnumDecl,
  RsFnDecl,
  RsImplBlock,
  RsModDecl,
  RsStructDecl,
  RsTraitDecl,
  RsUseItem,
} from '../src/targets/rust/rs-ast/index.ts';

describe('Rust Edition 2024 lexer', () => {
  test('tokenizes gen keyword, r#gen raw ident, and lifetimes', () => {
    const src = `gen fn foo<'a, 'static>(r#gen: &'a str) -> char { 'x' }`;
    const { tokens } = tokenizeRust(src);
    const genKw = tokens.find(t => t.raw === 'gen');
    expect(genKw?.kind).toBe('keyword');

    const rawGen = tokens.find(t => t.raw === 'r#gen');
    expect(rawGen?.kind).toBe('raw_ident');
    expect(rawGen?.value).toBe('gen');
    expect(rawGen?.isRaw).toBe(true);

    const lifetimes = tokens.filter(t => t.kind === 'lifetime').map(t => t.value);
    expect(lifetimes).toEqual(["'a", "'static", "'a"]);

    const ch = tokens.find(t => t.kind === 'char');
    expect(ch?.value).toBe('x');
  });

  test('tokenizes raw strings, byte strings, and Edition 2024 c-strings', () => {
    const src = [
      'let s1 = r#"hello "world""#;',
      'let s2 = r##"has "# inside"##;',
      'let b1 = b"bytes\\n";',
      'let b2 = br#"raw bytes"#;',
      'let c1 = c"cstr\\0";',
      'let c2 = cr#"raw "cstr""#;',
      'let bl = b\'a\';',
    ].join('\n');
    const { tokens } = tokenizeRust(src);
    expect(tokens.find(t => t.kind === 'raw_string')?.value).toBe('hello "world"');
    expect(tokens.filter(t => t.kind === 'raw_string')[1]?.value).toBe('has "# inside');
    expect(tokens.find(t => t.kind === 'byte_string')?.value).toBe('bytes\\n');
    expect(tokens.find(t => t.kind === 'raw_byte_string')?.value).toBe('raw bytes');
    expect(tokens.find(t => t.kind === 'c_string')?.value).toBe('cstr\\0');
    expect(tokens.find(t => t.kind === 'raw_c_string')?.value).toBe('raw "cstr"');
    expect(tokens.find(t => t.kind === 'byte')?.value).toBe('a');
  });

  test('handles nested block comments and inner/outer doc comments', () => {
    const src = [
      '//! inner line doc',
      '/*! inner block doc */',
      '/* outer /* nested /* deep */ end */ done */',
      '/// outer line doc',
      '/** outer block doc */',
      'fn documented() {}',
    ].join('\n');
    const { tokens } = tokenizeRust(src);
    expect(tokens.filter(t => t.kind === 'doc_inner').map(t => t.value.trim())).toEqual([
      'inner line doc',
      'inner block doc',
    ]);
    expect(tokens.filter(t => t.kind === 'doc_outer').map(t => t.value.trim())).toEqual([
      'outer line doc',
      'outer block doc',
    ]);
    expect(tokens.find(t => t.value === 'documented')?.span.line).toBe(6);
  });

  test('tokenizes numeric literals with underscores, radices, floats, and suffixes', () => {
    const src = 'let a = 1_000_u64; let b = 0xff_00; let c = 0b1010_0101; let d = 3.14_f64; let e = 1e-5f32; let r = 0..10;';
    const { tokens } = tokenizeRust(src);
    const nums = tokens.filter(t => t.kind === 'number').map(t => t.raw);
    expect(nums).toEqual(['1_000_u64', '0xff_00', '0b1010_0101', '3.14_f64', '1e-5f32', '0', '10']);
    expect(tokens.some(t => t.kind === 'punct' && t.value === '..')).toBe(true);
  });
});

describe('Rust item parser', () => {
  test('parses complex nested use trees and visibility variants', () => {
    const src = [
      'pub use crate::foo::{self, bar as baz, sub::*};',
      'pub(crate) use super::alpha::beta;',
      'pub(in crate::core) use ::std::collections::{HashMap, BTreeMap as Ordered};',
    ].join('\n');
    const ast = parseRustFile(src, 'lib.rs');
    expect(ast.items.length).toBe(3);

    const u0 = ast.items[0] as RsUseItem;
    expect(u0.vis.kind).toBe('pub');
    expect(u0.leadingColon).toBe(false);
    expect(u0.tree.kind).toBe('path');
    expect(u0.tree.name).toBe('crate');
    const group = u0.tree.items?.[0]?.items?.[0];
    expect(group?.kind).toBe('group');
    expect(group?.items?.length).toBe(3);
    expect(group?.items?.[0]?.kind).toBe('self');
    expect(group?.items?.[1]).toMatchObject({ kind: 'alias', name: 'bar', alias: 'baz' });
    expect(group?.items?.[2]?.items?.[0]?.kind).toBe('glob');

    const u1 = ast.items[1] as RsUseItem;
    expect(u1.vis.kind).toBe('pub_crate');

    const u2 = ast.items[2] as RsUseItem;
    expect(u2.vis.kind).toBe('pub_in');
    expect(u2.vis.path).toBe('crate::core');
    expect(u2.leadingColon).toBe(true);
  });

  test('parses inner/outer doc comments, attributes, and inline/external mod', () => {
    const src = [
      '//! Crate docs',
      '#![allow(dead_code)]',
      '/// External module doc',
      'pub(super) mod utils;',
      '#[cfg(test)]',
      'mod tests {',
      '    #[allow(unused_variables, clippy::all)]',
      '    fn helper() {}',
      '}',
    ].join('\n');
    const ast = parseRustFile(src, 'mod.rs');
    expect(ast.innerDocs.map(d => d.text.trim())).toEqual(['Crate docs']);
    expect(ast.innerAttrs[0]?.allows).toEqual(['dead_code']);

    const m0 = ast.items[0] as RsModDecl;
    expect(m0.kind).toBe('mod');
    expect(m0.isInline).toBe(false);
    expect(m0.vis.kind).toBe('pub_super');
    expect(m0.doc.map(d => d.text.trim())).toEqual(['External module doc']);

    const m1 = ast.items[1] as RsModDecl;
    expect(m1.isInline).toBe(true);
    expect(m1.isCfgTest).toBe(true);
    expect(m1.items.length).toBe(1);
    const fn = m1.items[0] as RsFnDecl;
    expect(fn.attrs[0]?.allows).toEqual(['unused_variables', 'clippy::all']);
  });

  test('parses structs, enums, traits, impls, and generic/where fn signatures', () => {
    const src = `
      /// User record
      #[derive(Debug, Clone)]
      pub struct User<T> where T: Send {
        pub id: u64,
        meta: T,
      }
      pub struct Pair(pub i32, i32);
      pub struct Marker;

      pub enum Event {
        Ping,
        Code(u16) = 1,
        Data { key: String, val: Vec<u8> },
      }

      pub unsafe trait Processor: Send + Sync {
        type Output;
        async fn run(&self, input: &str) -> Result<Self::Output, String> where Self: 'static;
      }

      impl<T: Send> User<T> {
        pub const unsafe extern "C" fn build(mut id: u64, (a, b): (i32, i32)) -> u64 {
          id + (a + b) as u64
        }
      }
    `;
    const ast = parseRustFile(src, 'types.rs');
    const named = ast.items[0] as RsStructDecl;
    expect(named.structKind).toBe('named');
    expect(named.attrs[0]?.derives).toEqual(['Debug', 'Clone']);
    expect(named.fields.length).toBe(2);
    expect(named.whereClause).toContain('Send');

    const tuple = ast.items[1] as RsStructDecl;
    expect(tuple.structKind).toBe('tuple');
    expect(tuple.fields.length).toBe(2);

    const unit = ast.items[2] as RsStructDecl;
    expect(unit.structKind).toBe('unit');

    const ev = ast.items[3] as RsEnumDecl;
    expect(ev.variants.map(v => v.variantKind)).toEqual(['unit', 'tuple', 'struct']);
    expect(ev.variants[1]?.discriminant).toBe('1');
    expect(ev.variants[2]?.fields.map(f => f.name)).toEqual(['key', 'val']);

    const tr = ast.items[4] as RsTraitDecl;
    expect(tr.isUnsafe).toBe(true);
    expect(tr.superTraits).toBe('Send + Sync');
    expect(tr.items.length).toBe(2);
    const trFn = tr.items[1] as RsFnDecl;
    expect(trFn.modifiers.isAsync).toBe(true);
    expect(trFn.hasBody).toBe(false);
    expect(trFn.returnType).toBe('Result<Self::Output, String>');

    const impl = ast.items[5] as RsImplBlock;
    expect(impl.selfType).toBe('User<T>');
    expect(impl.traitPath).toBeUndefined();
    const build = impl.items[0] as RsFnDecl;
    expect(build.modifiers).toMatchObject({ isConst: true, isUnsafe: true, externAbi: 'C' });
    expect(build.params[0]?.localNames).toEqual(['id']);
    expect(build.params[1]?.localNames).toEqual(['a', 'b']);
    expect(getBodyLineSpan(build).lines).toBeGreaterThanOrEqual(3);
  });
});

describe('Expression walker: match, calls, shadowing, and refs', () => {
  test('extracts match arms, guards, wildcards, and matches! macro', () => {
    const src = `
      fn classify(ev: Event) -> bool {
        let _x = match ev {
          Event::Ping | Event::Code(0) => true,
          Event::Code(n) if n > 10 => false,
          _ => false,
        };
        matches!(ev, Event::Ping)
      }
    `;
    const ast = parseRustFile(src);
    const fn = ast.items[0] as RsFnDecl;
    const matches = extractMatchExprs(fn.bodyTokens);
    expect(matches.length).toBe(2);

    const m0 = matches[0]!;
    expect(m0.kind).toBe('match');
    expect(m0.hasWildcard).toBe(true);
    expect(m0.arms.length).toBe(3);
    expect(m0.arms[0]?.patterns.map(p => p.path)).toEqual(['Event::Ping', 'Event::Code']);
    expect(m0.arms[1]?.guard).toBe('n > 10');

    const m1 = matches[1]!;
    expect(m1.kind).toBe('matches_macro');
    expect(m1.hasWildcard).toBe(false);
    expect(m1.arms[0]?.patterns[0]?.path).toBe('Event::Ping');
  });

  test('tracks local shadowing for call expressions and collects ident refs', () => {
    const src = `
      fn work(eval: fn() -> i32) {
        eval();
        std::fs::read_to_string("a");
        let helper = || 1;
        helper();
        let out = vec![1, 2].len();
        global_call(out);
        println!("{}", out);
      }
    `;
    const ast = parseRustFile(src);
    const fn = ast.items[0] as RsFnDecl;
    const calls = extractCallExprs(fn.bodyTokens, fn.params);

    expect(calls.find(c => c.callee === 'eval')).toMatchObject({ shadowed: true, shadowKind: 'param', argCount: 0 });
    expect(calls.find(c => c.callee === 'helper')).toMatchObject({ shadowed: true, shadowKind: 'let', argCount: 0 });
    expect(calls.find(c => c.callee === 'std::fs::read_to_string')).toMatchObject({ shadowed: false, argCount: 1 });
    expect(calls.find(c => c.callee === 'len')).toMatchObject({ isMethod: true, shadowed: false });
    expect(calls.find(c => c.callee === 'global_call')).toMatchObject({ shadowed: false, argCount: 1 });
    expect(calls.find(c => c.callee === 'println')).toMatchObject({ isMacro: true, shadowed: false });

    const refs = collectIdentRefs(fn.bodyTokens);
    expect(refs.some(r => r.path === 'std::fs::read_to_string')).toBe(true);
    expect(refs.some(r => r.name === 'global_call')).toBe(true);
  });
});

describe('Structural skeleton alpha-equivalence', () => {
  test('produces identical exactKey for alpha-renamed functions with different literals/types', () => {
    const src = `
      fn calc_a(x: i32, y: i32) -> i32 {
        let sum: i32 = x + y;
        let scaled = sum.checked_mul(10).unwrap_or_else(|| 0);
        if scaled > 100 {
          return scaled - 5;
        }
        scaled
      }
      fn calc_b(foo: i64, bar: i64) -> i64 {
        let total: i64 = foo + bar;
        let adjusted = total.checked_mul(42).unwrap_or_else(|| 9);
        if adjusted > 999 {
          return adjusted - 7;
        }
        adjusted
      }
    `;
    const ast = parseRustFile(src, 'math.rs');
    const sA = extractRustSkeleton(ast.items[0] as RsFnDecl, 'math.rs');
    const sB = extractRustSkeleton(ast.items[1] as RsFnDecl, 'math.rs');
    expect(sA.exactKey).toBe(sB.exactKey);
    expect(sA.shingles.size).toBeGreaterThan(0);
    expect(extractRustFileSkeletons(ast, 10).length).toBe(2);
  });
});

describe('Cargo.toml parser', () => {
  test('extracts package info, workspace members, renamed deps, inline tables, and dotted keys', () => {
    const toml = `
      [package]
      name = "canon-rs"
      edition = "2024" # Edition 2024

      [workspace]
      members = [
        "crates/core",
        "crates/cli",
      ]

      [dependencies]
      anyhow = "1.0"
      my_serde = { package = "serde", version = "1.0", features = ["derive"], optional = true }
      tokio.workspace = true
      tokio.features = ["rt"]

      [dev-dependencies]
      insta = { version = "1.40" }

      [build-dependencies]
      cc = "1.1"

      [workspace.dependencies]
      clap = { version = "4.5" }

      [dependencies.renamed_http]
      package = "reqwest"
      version = "0.12"
    `;
    const info = parseCargoToml(toml);
    expect(info.packageName).toBe('canon-rs');
    expect(info.edition).toBe('2024');
    expect(info.workspaceMembers).toEqual(['crates/core', 'crates/cli']);

    expect(info.dependencies.find(d => d.alias === 'anyhow')).toMatchObject({ packageName: 'anyhow', version: '1.0' });
    expect(info.dependencies.find(d => d.alias === 'my_serde')).toMatchObject({
      packageName: 'serde',
      version: '1.0',
      optional: true,
    });
    expect(info.dependencies.find(d => d.alias === 'tokio')).toMatchObject({ workspace: true });
    expect(info.dependencies.find(d => d.alias === 'renamed_http')).toMatchObject({
      packageName: 'reqwest',
      version: '0.12',
    });
    expect(info.devDependencies.map(d => d.packageName)).toEqual(['insta']);
    expect(info.buildDependencies.map(d => d.packageName)).toEqual(['cc']);
    expect(info.workspaceDependencies.map(d => d.packageName)).toEqual(['clap']);
  });
});
