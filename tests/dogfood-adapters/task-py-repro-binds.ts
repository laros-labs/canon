import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMemoProbe, initGitRepo, runCanonCli, resolvePythonExec, withTempWorkspace } from './probe-helpers.ts';

const PY_TOML = `[project]
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "python"

[codec]
int = "number"
`;

function parseDiags(stdout: string): { readonly code: string; readonly message: string }[] {
  return JSON.parse(stdout) as { readonly code: string; readonly message: string }[];
}

function runPyVerify(cwd: string) {
  return runCanonCli(['task', 'verify', '--json'], { cwd, env: { CANON_PYTHON: resolvePythonExec() } });
}

function evalPyTaskReproCase(c: string): boolean {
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
            return res.status === 1 && parseDiags(res.stdout).some((d) => d.code === 'E707');
          }
          const headFail = runPyVerify(dir);
          if (headFail.status !== 1 || !parseDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/counter/adapter.py'), makeAdapter(false), 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parseDiags(pass.stdout).length === 0;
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
          if (headFail.status !== 1 || !parseDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/math_ext/fns.py'), 'def clamp_pos(n):\n    return n if n > 0 else 0\n', 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parseDiags(pass.stdout).length === 0;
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
          if (headFail.status !== 1 || !parseDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/filing/schema.py'), makeSchema(1), 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parseDiags(pass.stdout).length === 0;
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
          if (partialFail.status !== 1 || !parseDiags(partialFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/filing/schema.py'), makeSchema(false), 'utf8');
          const fullPass = runPyVerify(dir);
          return fullPass.status === 0 && parseDiags(fullPass.stdout).length === 0;
        },
      );
    }

    case 'adapter_repro_seeded_entity': {
      const spec = `canon 0.8
area tickets
  owns code "src/tickets/"
  binds adapter py_tickets = "../src/tickets/adapter.py"::TicketAdapter
entity Ticket bound 3 {
  var open: Bool
}
action open_ticket() -> Ticket
  because "Opens a new ticket."
{
  let t = create Ticket { open: true }
  return t
}
action close_ticket(t: Ticket) -> Bool
  because "Closes an open ticket."
{
  requires t.open
  t.open := false
  return true
}
example "closes seeded ticket"
  because "Seeded live Ticket entities must remain available to hydrate and step."
{
  given t = create Ticket { open: true }
  step r = close_ticket(t)
  expect r == true
}
`;
      const makeAdapter = (buggy: boolean) => `class TicketAdapter:
    name = "py_tickets"
    def __init__(self):
        self._seq = 0
    def init(self, atoms, handles):
        return {"open": {}}
    def hydrate(self, state, handles):
        open_map = {}
        for h, row in (state.entities.get("Ticket") or {}).items():
            rid = f"real-{h}"
            handles.bind(h, rid)
            open_map[rid] = bool(row.open if hasattr(row, "open") else row.get("open", False))
        return {"open": open_map}
    def step(self, driver, call, handles):
        if call["action"] == "open_ticket":
            self._seq += 1
            rid = f"seq-{self._seq}"
            driver["open"][rid] = True
            return {"action": "open_ticket", "result": handles.created("Ticket", rid)}
        if call["action"] == "close_ticket":
            rid = handles.to_real(call["args"]["t"])
            if ${buggy ? 'True' : 'not driver["open"].get(rid, False)'}:
                return {"action": "close_ticket", "result": False}
            driver["open"][rid] = False
            return {"action": "close_ticket", "result": True}
        return {"action": call["action"], "result": None}
`;
      return withTempWorkspace(
        'py-adapter-seeded-entity',
        {
          'canon.toml': PY_TOML,
          'specs/tickets.canon': spec,
          'src/tickets/adapter.py': makeAdapter(true),
        },
        (dir) => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 0.8
task bugfix "Close seeded ticket" {
  base: "main"
  scope { allow_code: [owns(tickets)] }
  repro { example tickets::"closes seeded ticket" on adapter("py_tickets") }
  verify { areas: [tickets] }
}
`,
            'utf8',
          );
          const headFail = runPyVerify(dir);
          if (headFail.status !== 1 || !parseDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/tickets/adapter.py'), makeAdapter(false), 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parseDiags(pass.stdout).length === 0;
        },
      );
    }

    case 'binds_schema_map_repro_and_test': {
      const baseSpec = `canon 0.8
area parcels
  owns code "src/parcels/"
  binds schema ParcelCounts = "../src/parcels/schema.py"::validate_counts
record ParcelCounts {
  counts: Map<String, Int>
}
`;
      const headExample = `
example "counts map"
  because "Schema-only repro and canon test must marshal maps as Python dicts."
{
  let p = ParcelCounts { counts: map_of(["parcel" -> 3]) }
  expect get(p.counts, "parcel") == some(3)
}
`;
      const makeSchema = (rejectParcelThree: boolean) => `def validate_counts(wire):
    if not isinstance(wire, dict):
        return False
    c = wire.get("counts")
    if not isinstance(c, dict):
        return False
    for k, v in c.items():
        if not isinstance(k, str) or not (isinstance(v, int) and not isinstance(v, bool)):
            return False
    return ${rejectParcelThree ? 'c.get("parcel") != 3' : 'True'}
`;
      return withTempWorkspace(
        'py-binds-schema-map',
        {
          'canon.toml': PY_TOML,
          'specs/parcels.canon': baseSpec,
          'src/parcels/schema.py': makeSchema(true),
        },
        (dir) => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(join(dir, 'specs/parcels.canon'), `${baseSpec}${headExample}`, 'utf8');
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 0.8
task bugfix "Accept parcel count maps" {
  base: "main"
  scope {
    allow_spec: [+example parcels]
    allow_code: [owns(parcels)]
  }
  repro { example parcels::"counts map" on binds }
  verify { areas: [parcels] }
}
`,
            'utf8',
          );
          const headFail = runPyVerify(dir);
          if (headFail.status !== 1 || !parseDiags(headFail.stdout).some((d) => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/parcels/schema.py'), makeSchema(false), 'utf8');
          const pass = runPyVerify(dir);
          const testRes = runCanonCli(['test', '--json'], { cwd: dir, env: { CANON_PYTHON: resolvePythonExec() } });
          return (
            pass.status === 0 &&
            parseDiags(pass.stdout).length === 0 &&
            testRes.status === 0 &&
            parseDiags(testRes.stdout).length === 0
          );
        },
      );
    }

    default:
      throw new Error(`Unknown PyTaskReproCase "${c}"`);
  }
}

export const livePyTaskReproCase = createMemoProbe(evalPyTaskReproCase);
