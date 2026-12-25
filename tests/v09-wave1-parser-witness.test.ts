import { describe, expect, test } from 'bun:test';
import { checkProgram, diffPrograms, format, parse, type CheckedFileInput } from '../src/core/index.ts';
import { resolveActionCallForState } from '../src/core/adapter-remap.ts';
import { formatLatticeDecl } from '../src/core/formatter/type_decls.ts';
import { CommentCursor } from '../src/core/formatter/comments.ts';
import { reviveWitnessValueForType, validateWitnessValue } from '../src/core/runtime/witness-value.ts';

function parseAndCheck(src: string, file = 'test.canon') {
  const p = parse(src, file, { checkFileName: false });
  if (p.ast === null) {
    return { parseDiags: p.diagnostics, checkDiags: [] as typeof p.diagnostics, program: null, ast: null };
  }
  const input: CheckedFileInput = { file, ast: p.ast };
  const c = checkProgram([input]);
  return { parseDiags: p.diagnostics, checkDiags: c.diagnostics, program: c.program, ast: p.ast };
}

function mustCheck(src: string, file = 'test.canon') {
  const res = parseAndCheck(src, file);
  const all = [...res.parseDiags, ...res.checkDiags].filter(d => d.severity === 'error');
  if (all.length > 0 || res.program === null || res.ast === null) {
    throw new Error(`Expected valid spec, got: ${all.map(d => `${d.code}: ${d.message}`).join('; ')}`);
  }
  return { program: res.program, ast: res.ast, area: res.program.areaOrder[0]! };
}

describe('Wave 1: witness-value (C-P0-7) & adapter-remap (P2)', () => {
  test('map rejects duplicate semantic keys and returns canonical sorted map', () => {
    const { area, program } = mustCheck(`canon 0.8
area m
type Dec = Decimal(6, 2)
type M = Map<Dec, Int>
type MS = Map<String, Int>
`);
    const decMapT = area.types.get('M')!.semType;
    const strMapT = area.types.get('MS')!.semType;

    // Duplicate semantic Decimal keys ("1.0" == "1.00") rejected
    const dupRes = validateWitnessValue(
      [
        ['1.0', 1],
        ['1.00', 2],
      ],
      decMapT,
      area,
      program,
    );
    expect(dupRes.ok).toBe(false);

    // Distinct keys sorted canonically
    const okVal = reviveWitnessValueForType(
      [
        ['z', 1],
        ['a', 2],
      ],
      strMapT,
      area,
      program,
    );
    expect(okVal.kind).toBe('map');
    if (okVal.kind === 'map') {
      expect(okVal.entries.map(e => (e.key.kind === 'string' ? e.key.value : ''))).toEqual(['a', 'z']);
    }
  });

  test('set rejects duplicate semantic elements and returns canonical sorted set', () => {
    const { area, program } = mustCheck(`canon 0.8
area s
type Dec = Decimal(6, 2)
type S = Set<Dec>
type SI = Set<Int>
`);
    const decSetT = area.types.get('S')!.semType;
    const intSetT = area.types.get('SI')!.semType;

    const dupRes = validateWitnessValue(['1.0', '1.00'], decSetT, area, program);
    expect(dupRes.ok).toBe(false);

    const okVal = reviveWitnessValueForType([3, 1, 2], intSetT, area, program);
    expect(okVal.kind).toBe('set');
    if (okVal.kind === 'set') {
      expect(okVal.elements.map(e => (e.kind === 'int' ? e.value : -1n))).toEqual([1n, 2n, 3n]);
    }
  });

  test('option only unwraps {tag: none/some} when needsBoxedOption(elem) is true', () => {
    const { area, program } = mustCheck(`canon 0.8
area o
record Tagged {
  tag: String
}
type OptTagged = Option<Tagged>
type OptOpt = Option<Option<Int>>
type OptUnit = Option<Unit>
`);
    const optTaggedT = area.types.get('OptTagged')!.semType;
    const optOptT = area.types.get('OptOpt')!.semType;
    const optUnitT = area.types.get('OptUnit')!.semType;

    // Option<Tagged> with { tag: "none" } must revive as some(Tagged { tag: "none" }), NOT none!
    const revivedRec = reviveWitnessValueForType({ tag: 'none' }, optTaggedT, area, program);
    expect(revivedRec.kind).toBe('option');
    if (revivedRec.kind === 'option') {
      expect(revivedRec.value).not.toBeNull();
      expect(revivedRec.value?.kind).toBe('record');
      if (revivedRec.value?.kind === 'record') {
        expect(revivedRec.value.fields[0]?.value).toEqual({ kind: 'string', value: 'none' });
      }
    }

    // Boxed Option<Option<Int>> and Option<Unit> still unwrap { tag: 'none' } / { tag: 'some', value }
    expect(reviveWitnessValueForType({ tag: 'none' }, optOptT, area, program)).toEqual({ kind: 'option', value: null });
    expect(reviveWitnessValueForType({ tag: 'some', value: null }, optOptT, area, program)).toEqual({
      kind: 'option',
      value: { kind: 'option', value: null },
    });
    expect(reviveWitnessValueForType({ tag: 'some', value: null }, optUnitT, area, program)).toEqual({
      kind: 'option',
      value: { kind: 'unit' },
    });
  });

  test('adapter-remap remaps dead entity handles inside Result ok and err payloads', () => {
    const { area, program } = mustCheck(`canon 0.8
area r
entity Item bound 2 {
  val: Int
}
action mk_item() -> Item because "Creates an item." {
  let it = create Item { val: 1 }
  return it
}
action use_res(res: Result<Item, Item>) because "Exercises Result entity remapping." {
}
`);
    const state = {
      atoms: {},
      bounds: {},
      nextEntityIds: {},
      entities: { Item: new Map<`Item#${number}`, unknown>([['Item#2', { val: 10n }]]) },
      state: {},
    };
    const eq = (a: unknown, b: unknown) => a === b;
    const remappedOk = resolveActionCallForState(
      { action: 'use_res', args: { res: { ok: true, value: 'Item#1' } } },
      state,
      area,
      program,
      eq,
    );
    expect(remappedOk.args['res']).toEqual({ ok: true, value: 'Item#2' });

    const remappedErr = resolveActionCallForState(
      { action: 'use_res', args: { res: { ok: false, value: 'Item#1' } } },
      state,
      area,
      program,
      eq,
    );
    expect(remappedErr.args['res']).toEqual({ ok: false, value: 'Item#2' });
  });
});

describe('Wave 1: tuple(...) pattern syntax & formatter round-trip (P1)', () => {
  test('parses, checks, and round-trip formats tuple(true, let n)', () => {
    const src = `canon 0.8

area tup

rule pick(pair: (Bool, Int)) -> Int because "Matches tuple elements." =
  match pair {
    | tuple(true, let n) => n
    | tuple(false, _) => 0
  }
`;
    const { ast } = mustCheck(src);
    const formatted = format(ast);
    expect(formatted).toContain('tuple(true, let n) => n');
    const reparsed = parse(formatted, 'tup.canon', { checkFileName: false });
    expect(reparsed.diagnostics).toEqual([]);
    expect(format(reparsed.ast!)).toBe(formatted);
  });
});

describe('Wave 1: eliminate __error__ diagnostic leaks & cascades + hints (P1)', () => {
  test('synth does not emit E201 for __error__ placeholder ref', () => {
    const res = parseAndCheck(`canon 0.8
area e
rule f(x: Int) -> Int because "Broken expr." = x +
`);
    const all = [...res.parseDiags, ...res.checkDiags];
    expect(all.some(d => d.code === 'E201' && d.message.includes('__error__'))).toBe(false);
  });

  test('action assignment with "=" emits single E101 and avoids bogus E215', () => {
    const res = parseAndCheck(`canon 0.8
area a
state {
  var count: Int = 0
}
action bump() because "Increments count." {
  state.count = state.count + 1
  state.count := 2
}
`);
    const all = [...res.parseDiags, ...res.checkDiags];
    const eqErrors = all.filter(d => d.code === 'E101' && d.message.includes('use ":=" instead of "="'));
    expect(eqErrors.length).toBe(1);
    expect(all.some(d => d.code === 'E215')).toBe(false);
  });

  test('grid header error suppresses __error__ leak and includes format hint', () => {
    const res = parseAndCheck(`canon 0.8
area g
rule f(a: Bool, b: Bool) -> Bool because "Grid header." = true
grid tbl(a: Bool, b: Bool) -> Bool because "Tests grid header." {
  | a | 123 => out |
  | true | true => true |
  | _ | _ => false |
}
`);
    const all = [...res.parseDiags, ...res.checkDiags];
    expect(all.some(d => d.message.includes('__error__'))).toBe(false);

    const mismatch = parseAndCheck(`canon 0.8
area g2
grid tbl(a: Bool, b: Bool) -> Bool because "Tests grid header mismatch." {
  | a | c => out |
  | true | true => true |
  | _ | _ => false |
}
`);
    const e106 = mismatch.parseDiags.find(d => d.code === 'E106');
    expect(e106?.hint).toContain('| col1 | col2 => out |');
  });

  test('missing because emits single E101 with hint and no E217; explicit empty because "" still emits E217', () => {
    const missing = parseAndCheck(`canon 0.8
area b1
rule f(x: Int) -> Int = x + 1
`);
    const allMissing = [...missing.parseDiags, ...missing.checkDiags];
    const e101s = allMissing.filter(d => d.code === 'E101');
    expect(e101s.length).toBe(1);
    expect(e101s[0]?.hint).toContain(`Add 'because "rationale"' before '=' or '{'`);
    expect(allMissing.some(d => d.code === 'E217')).toBe(false);

    const empty = parseAndCheck(`canon 0.8
area b2
rule f(x: Int) -> Int because "" = x + 1
`);
    const allEmpty = [...empty.parseDiags, ...empty.checkDiags];
    expect(allEmpty.some(d => d.code === 'E217')).toBe(true);
  });

  test('TypeName.member emits E201 with :: hint; rest map_of fixed-field collision emits E315', () => {
    const dotRes = parseAndCheck(`canon 0.8
area d
enum Status = active | paused
rule f() -> Status because "Uses dot instead of ::." = Status.active
`);
    const dotE201 = dotRes.checkDiags.find(d => d.code === 'E201');
    expect(dotE201?.hint).toBe('Use "Status::active" (or bare "active") for enum/lattice variants.');

    const restRes = parseAndCheck(`canon 0.8
area rest_col
record Payload {
  id: Int
  ..extra: Map<String, Int>
}
rule mk() -> Payload because "Collides rest key with fixed field." =
  Payload { id: 1, extra: map_of(["id" -> 2]) }
`);
    expect(restRes.checkDiags.some(d => d.code === 'E315')).toBe(true);
  });
});

describe('Wave 1: formatter comments & W307 semantic diff (P2)', () => {
  test('formatEnumDecl preserves subDecl comments before codecOpts and formatTypeDecl/formatLatticeDecl drain internal comments', () => {
    const src = `canon 0.8

area fmt_c

enum Color = red | green | blue
  -- subset comment
  subset Warm = red
  codec with { wire: "string" }

type Shape =
  -- circle variant
  | circle(Int)
  -- square variant
  | square(Int)

rule flag() -> Bool because "Next decl." = true
`;
    const p = parse(src, 'fmt_c.canon', { checkFileName: false });
    expect(p.diagnostics).toEqual([]);
    const out = format(p.ast!);
    expect(out.indexOf('-- subset comment')).toBeLessThan(out.indexOf('subset Warm'));
    expect(out.indexOf('subset Warm')).toBeLessThan(out.indexOf('codec with'));
    // Internal comments on Shape must not leak onto `rule flag`
    expect(out.indexOf('-- circle variant')).toBeLessThan(out.indexOf('rule flag'));
    expect(out.indexOf('-- square variant')).toBeLessThan(out.indexOf('rule flag'));
    const reparse = parse(out, 'fmt_c.canon', { checkFileName: false });
    expect(reparse.diagnostics).toEqual([]);

    const latSrc = `canon 0.8
area lat_c
lattice Tier {
  -- first chain
  low < mid,
  -- second chain
  mid < high
}
`;
    const lp = parse(latSrc, 'lat_c.canon', { checkFileName: false });
    expect(lp.diagnostics).toEqual([]);
    const latDecl = lp.ast!.decls[0]!;
    expect(latDecl.kind).toBe('LatticeDecl');
    if (latDecl.kind === 'LatticeDecl') {
      const cc = new CommentCursor(lp.ast!.comments);
      const latOut = formatLatticeDecl(latDecl, cc);
      expect(latOut).toContain('-- first chain');
      expect(latOut).toContain('-- second chain');
      expect(cc.takeRemaining()).toEqual([]);
    }
  });

  test('W307 detects wildcard absorption in Action/Query/Law/Invariant, tagged union, (_)/(a, _), and let-bound scrutinees', () => {
    const baseSrc = `canon 0.8
area w
enum Status = active | paused
type Event = ping | pong(Int)
state {
  var st: Status = active
}
rule r_paren(s: Status) -> Int because "Paren catch-all." =
  match by priority s {
    | active => 1
    | (_) => 2
  }
rule r_disj(s: Status) -> Int because "Disjunction catch-all." =
  match s {
    | active, _ => 1
  }
rule r_let(s: Status) -> Int because "Let-bound scrutinee." =
  let cur = s;
  match by priority cur {
    | active => 1
    | _ => 2
  }
rule r_union(e: Event) -> Int because "Union catch-all." =
  match by priority e {
    | ping => 1
    | _ => 2
  }
action do_act(s: Status) -> Int because "Action match." {
  return match by priority s {
    | active => 1
    | _ => 2
  }
}
query q_read(s: Status) -> Int because "Query match." {
  return match by priority s {
    | active => 1
    | _ => 2
  }
}
law l_check [pure] because "Law match." {
  for any s: Status:
    match by priority s {
      | active => true
      | _ => true
    }
}
invariant inv_check because "Invariant match." {
  match by priority state.st {
    | active => true
    | _ => true
  }
}
`;
    const headSrc = baseSrc
      .replace('enum Status = active | paused', 'enum Status = active | paused | archived')
      .replace('type Event = ping | pong(Int)', 'type Event = ping | pong(Int) | reset');

    const base = mustCheck(baseSrc).program;
    const head = mustCheck(headSrc).program;
    const diff = diffPrograms(base, head, 'base');

    const hitDecls = new Set(diff.wildcard_absorptions.map(w => `${w.grid}:${w.enum_name}:${w.new_variants.join(',')}`));
    expect(hitDecls.has('r_paren:Status:archived')).toBe(true);
    expect(hitDecls.has('r_disj:Status:archived')).toBe(true);
    expect(hitDecls.has('r_let:Status:archived')).toBe(true);
    expect(hitDecls.has('r_union:Event:reset')).toBe(true);
    expect(hitDecls.has('do_act:Status:archived')).toBe(true);
    expect(hitDecls.has('q_read:Status:archived')).toBe(true);
    expect(hitDecls.has('l_check:Status:archived')).toBe(true);
    expect(hitDecls.has('inv_check:Status:archived')).toBe(true);
    expect(diff.diagnostics.filter(d => d.code === 'W307').length).toBeGreaterThanOrEqual(8);
  });

  test('diffPrograms reports codec changes when baseCodec / headCodec differ', () => {
    const src = `canon 0.8
area c
rule flag() -> Bool because "Simple." = true
`;
    const p1 = mustCheck(src).program;
    const p2 = mustCheck(src).program;

    const same = diffPrograms(p1, p2, 'base', {
      baseCodec: { field_case: 'preserve', option: 'null', int: 'number' },
      headCodec: { field_case: 'preserve', option: 'null', int: 'number' },
    });
    expect(same.changed_symbols.some(s => s.kind === 'codec')).toBe(false);

    const changed = diffPrograms(p1, p2, 'base', {
      baseCodec: { field_case: 'preserve', option: 'null', int: 'number' },
      headCodec: { field_case: 'camel', option: 'null', int: 'bigint' },
    });
    expect(changed.changed_symbols.some(s => s.kind === 'codec' && s.change === 'modified')).toBe(true);
  });
});
