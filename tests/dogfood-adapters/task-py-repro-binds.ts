import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMemoProbe, initGitRepo, withTempWorkspace } from './probe-helpers.ts';
import { PY_TOML, evalPyTaskReproExtraCase, parsePyReproDiags, runPyVerify } from './task-py-repro-extra-binds.ts';

function evalPyTaskReproCase(c: string): boolean {
  const extra = evalPyTaskReproExtraCase(c);
  if (extra !== undefined) return extra;
  switch (c) {
    case 'adapter_repro_red_to_green':
    case 'adapter_repro_e707': {
      const spec = `canon 0.8
area counter
  owns code "src/counter/"
  binds adapter py_counter = "../src/counter/adapter.py"::CounterAdapter
state { count: Int = 0 }
action inc(amount: Int) -> Int
  because "Increment counter."
{
  requires amount > 0
  state.count := state.count + amount
  return next(state.count)
}
example "adds two"
  because "Increment by two."
{
  step r = inc(2)
  expect r == 2
}
`;
      const makeAdapter = (buggy: boolean) => `class CounterAdapter:
    name = "py_counter"
    def init(self, atoms, handles):
        return {"count": 0}
    def step(self, driver, call, handles):
        if call["action"] == "inc":
            driver["count"] += ${buggy ? '1' : 'call["args"]["amount"]'}
            return {"action": "inc", "result": driver["count"]}
        return {"action": call["action"], "result": None}
`;
      const isE707 = c === 'adapter_repro_e707';
      return withTempWorkspace(
        `py-${c}`,
        {
          'canon.toml': PY_TOML,
          'specs/counter.canon': spec,
          'src/counter/adapter.py': makeAdapter(!isE707),
        },
        (dir) => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 0.8
task bugfix "Fix increment amount" {
  base: "main"
  scope { allow_code: [owns(counter)] }
  repro { example counter::"adds two" on adapter("py_counter") }
  verify { areas: [counter] }
}
`,
            'utf8',
          );
          if (isE707) {
            const res = runPyVerify(dir);
            return res.status === 1 && parsePyReproDiags(res.stdout).some((d) => d.code === 'E707');
          }
          const headFail = runPyVerify(dir);
          if (headFail.status !== 1 || !parsePyReproDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/counter/adapter.py'), makeAdapter(false), 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parsePyReproDiags(pass.stdout).length === 0;
        },
      );
    }

    case 'binds_fn_repro_red_to_green': {
      const baseSpec = `canon 0.8
area math_ext
  owns code "src/math_ext/"
  binds fn clamp_pos(n: Int) -> Int = "../src/math_ext/fns.py"::clamp_pos
`;
      const headExample = `
example "clamps negative"
  because "Regression test."
{
  expect clamp_pos(-5) == 0 and clamp_pos(3) == 3
}
`;
      return withTempWorkspace(
        'py-binds-fn-repro',
        {
          'canon.toml': PY_TOML,
          'specs/math_ext.canon': baseSpec,
          'src/math_ext/fns.py': 'def clamp_pos(n):\n    return n\n',
        },
        (dir) => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(join(dir, 'specs/math_ext.canon'), `${baseSpec}${headExample}`, 'utf8');
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 0.8
task bugfix "Clamp negative ints" {
  base: "main"
  scope {
    allow_spec: [+example math_ext]
    allow_code: [owns(math_ext)]
  }
  repro { example math_ext::"clamps negative" on binds }
  verify { areas: [math_ext] }
}
`,
            'utf8',
          );
          const headFail = runPyVerify(dir);
          if (headFail.status !== 1 || !parsePyReproDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/math_ext/fns.py'), 'def clamp_pos(n):\n    return n if n > 0 else 0\n', 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parsePyReproDiags(pass.stdout).length === 0;
        },
      );
    }

    case 'binds_schema_repro_red_to_green': {
      const baseSpec = `canon 0.8
area filing
  owns code "src/filing/"
  binds schema Statement = "../src/filing/schema.py"::validate_statement
record Statement { quotes: List<String> }
`;
      const headExample = `
example "accepts single quote"
  because "Regression test."
{
  let s = Statement { quotes: ["ok"] }
  expect len(s.quotes) == 1
}
`;
      const makeSchema = (minLen: number) => `def validate_statement(wire):
    q = wire.get("quotes") if isinstance(wire, dict) else None
    return isinstance(q, list) and len(q) >= ${minLen}
`;
      return withTempWorkspace(
        'py-binds-schema-repro',
        {
          'canon.toml': PY_TOML,
          'specs/filing.canon': baseSpec,
          'src/filing/schema.py': makeSchema(2),
        },
        (dir) => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(join(dir, 'specs/filing.canon'), `${baseSpec}${headExample}`, 'utf8');
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 0.8
task bugfix "Accept single-quote statement" {
  base: "main"
  scope {
    allow_spec: [+example filing]
    allow_code: [owns(filing)]
  }
  repro { example filing::"accepts single quote" on binds }
  verify { areas: [] }
}
`,
            'utf8',
          );
          const headFail = runPyVerify(dir);
          if (headFail.status !== 1 || !parsePyReproDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/filing/schema.py'), makeSchema(1), 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parsePyReproDiags(pass.stdout).length === 0;
        },
      );
    }

    case 'binds_fn_and_schema_rejects_partial_fix': {
      const baseSpec = `canon 0.8
area filing
  owns code "src/filing/"
  binds fn make_quote(raw: String) -> String = "../src/filing/fns.py"::make_quote
  binds schema Statement = "../src/filing/schema.py"::validate_statement
record Statement { quotes: List<String> }
`;
      const headExample = `
example "normalizes and validates quote"
  because "Both function and schema must accept the quote."
{
  let s = Statement { quotes: [make_quote("  ok  ")] }
  expect s.quotes == ["ok"]
}
`;
      const makeSchema = (rejectOk: boolean) => `def validate_statement(wire):
    q = wire.get("quotes") if isinstance(wire, dict) else None
    return isinstance(q, list) and len(q) >= 1 and (${rejectOk ? 'False' : 'q[0] == "ok"'})
`;
      return withTempWorkspace(
        'py-binds-fn-and-schema-repro',
        {
          'canon.toml': PY_TOML,
          'specs/filing.canon': baseSpec,
          'src/filing/fns.py': 'def make_quote(raw):\n    return raw\n',
          'src/filing/schema.py': makeSchema(true),
        },
        (dir) => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(join(dir, 'specs/filing.canon'), `${baseSpec}${headExample}`, 'utf8');
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 0.8
task bugfix "Trim quotes and accept valid statement" {
  base: "main"
  scope {
    allow_spec: [+example filing]
    allow_code: [owns(filing)]
  }
  repro { example filing::"normalizes and validates quote" on binds }
  verify { areas: [] }
}
`,
            'utf8',
          );
          writeFileSync(join(dir, 'src/filing/fns.py'), 'def make_quote(raw):\n    return raw.strip()\n', 'utf8');
          const partialFail = runPyVerify(dir);
          if (partialFail.status !== 1 || !parsePyReproDiags(partialFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/filing/schema.py'), makeSchema(false), 'utf8');
          const fullPass = runPyVerify(dir);
          return fullPass.status === 0 && parsePyReproDiags(fullPass.stdout).length === 0;
        },
      );
    }

    default:
      throw new Error(`Unknown PyTaskReproCase "${c}"`);
  }
}

export const livePyTaskReproCase = createMemoProbe(evalPyTaskReproCase);
