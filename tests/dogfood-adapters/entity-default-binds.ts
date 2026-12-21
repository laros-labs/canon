import { checkProgram, parse } from '../../src/core/index.ts';
import { diffPrograms } from '../../src/core/diff.ts';
import { format } from '../../src/core/formatter.ts';
import { wireToOracleValue } from '../../src/targets/ts/adapter-codec.ts';
import { createMemoProbe } from './probe-helpers.ts';

const header = 'canon 0.8\narea probe\n';
function checked(body: string) {
  const parsed = parse(header + body, 'specs/probe.canon');
  if (parsed.ast === null || parsed.diagnostics.some(d => d.severity === 'error')) return null;
  return checkProgram([{ file: 'specs/probe.canon', ast: parsed.ast }]);
}
function valid(body: string): boolean {
  const result = checked(body);
  return result !== null && !result.diagnostics.some(d => d.severity === 'error');
}
function rejected(body: string, code: string): boolean {
  return checked(body)?.diagnostics.some(d => d.code === code) === true;
}
const entity = 'entity Actor bound 5 { static name: String, var active: Bool = true, var merged_into: Actor? = none }\n';
const make = 'action make(name: String) -> Actor because "Make." { let a = create Actor { name: name } return a }\n';
const examples = `example "default" because "Defaults." {
  step a = make("a")
  expect a.active == true
  expect a.merged_into == none
}\n`;

export const liveEntityDefaultCase = createMemoProbe((c: string): boolean => {
  switch (c) {
    case 'omitted':
      return (
        valid(entity + make + examples) &&
        valid(
          entity +
            `
action make_many() -> List<Actor> because "Create many." {
  let created = create_each n in [1, 2] => Actor { name: "x" }
  return created
}
example "seed" because "Seed." { given a = create Actor { name: "a" } expect a.active == true }
`,
        ) &&
        rejected(entity + 'example "seed" because "Seed." { given a: Actor { name: "a" } expect a.active == true }', 'E221')
      );
    case 'explicit_falsy':
      return valid(`entity Item bound 3 { flag: Bool = true, n: Int = 3, text: String = "x", ref: Item? = none }
action make() -> Item because "Make." { let a = create Item { flag: false, n: 0, text: "", ref: none } return a }
example "explicit" because "Overrides." { step a = make() expect a.flag == false expect a.n == 0 expect a.text == "" expect a.ref == none }`);
    case 'required_missing':
      return rejected(entity + 'action make() -> Actor because "Make." { let a = create Actor {} return a }', 'E221');
    case 'optional_missing':
      return rejected(
        'entity Item bound 2 { optional: Item? }\naction make() -> Item because "Make." { let a = create Item {} return a }',
        'E221',
      );
    case 'invalid_type':
      return (
        rejected('entity Item bound 2 { flag: Bool = 5 }', 'E205') &&
        rejected('type Positive = Int where self > 0\nentity Item bound 2 { n: Positive = 0 }', 'E407')
      );
    case 'sibling':
      return rejected('entity Item bound 2 { n: Int, x: Int = n }', 'E201');
    case 'ambient':
      return rejected('entity Item bound 2 { x: Int = state.n }\nstate { n: Int = 1 }', 'E212');
    case 'indirect_context':
      return (
        rejected(
          'entity Item bound 2 { x: Int = indirect() }\nstate { n: Int = 1 }\nrule indirect() -> Int because "Read." = state.n',
          'E212',
        ) &&
        rejected(
          'atom Key bound 2\nrule hidden() -> Int because "Hidden." = if false then len(instances(Key)) else 0\nentity Item bound 2 { x: Int = hidden() }',
          'E212',
        )
      );
    case 'pure_call':
      return valid(
        'rule one() -> Int because "Constant." = 1\nentity Item bound 2 { x: Int = one() }\naction make() -> Item because "Make." { let a = create Item {} return a }\nexample "call" because "Call." { step a = make() expect a.x == 1 }',
      );
    case 'collections':
      return valid(
        'entity Item bound 3 { var values: Set<Int> = {} }\naction make() -> Item because "Make." { let a = create Item {} return a }\naction change(a: Item) because "Change." { a.values := {1} }\nexample "fresh" because "Fresh." { step a = make() step b = make() step change(a) expect a.values == {1} expect b.values == {} }',
      );
    case 'formatter': {
      const p = parse(header + entity, 'specs/probe.canon');
      if (p.ast === null) return false;
      const formatted = format(p.ast);
      const q = parse(formatted, 'specs/probe.canon');
      return (
        q.ast !== null &&
        format(q.ast) === formatted &&
        formatted.includes('active: Bool = true') &&
        formatted.includes('merged_into: Actor? = none')
      );
    }
    case 'diff': {
      const a = checked('entity Item bound 2 { flag: Bool }');
      const b = checked('entity Item bound 2 { flag: Bool = true }');
      const d = checked('entity Item bound 2 { flag: Bool = false }');
      if (a === null || b === null || d === null) return false;
      return [
        [a, b],
        [b, d],
        [b, a],
      ].every(([x, y]) => diffPrograms(x!.program, y!.program).changed_symbols.some(s => s.kind === 'entity' && s.change === 'modified'));
    }
    case 'projection': {
      const result = checked('entity Item bound 2 { flag: Bool = true }');
      const ent = result?.program.areas.get('probe')?.types.get('Item')?.semType;
      if (result === null || ent?.kind !== 'entity') return false;
      try {
        wireToOracleValue(
          {},
          { kind: 'record', fields: new Map([...ent.fields].map(([n, f]) => [n, f.type])) },
          { opts: {}, program: result.program, label: 'project' },
        );
        return false;
      } catch {
        return true;
      }
    }
    default:
      return false;
  }
});
