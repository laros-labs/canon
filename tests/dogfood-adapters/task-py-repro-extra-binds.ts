import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initGitRepo, runCanonCli, resolvePythonExec, withTempWorkspace } from './probe-helpers.ts';

export const PY_TOML = `[project]
specs_dir = "specs"
gen_dir = ".canon-gen"
target = "python"

[codec]
int = "number"
`;

export function parsePyReproDiags(stdout: string): { readonly code: string; readonly message: string }[] {
  const parsed = JSON.parse(stdout || '[]') as
    | { readonly code: string; readonly message: string }[]
    | { readonly diagnostics?: { readonly code: string; readonly message: string }[] };
  return Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
}

export function runPyVerify(cwd: string) {
  return runCanonCli(['task', 'verify', '--json'], { cwd, env: { CANON_PYTHON: resolvePythonExec() } });
}

export function evalPyTaskReproExtraCase(c: string): boolean | undefined {
  switch (c) {
    case 'adapter_repro_seeded_entity': {
      const spec = `canon 1.0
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
        { 'canon.toml': PY_TOML, 'specs/tickets.canon': spec, 'src/tickets/adapter.py': makeAdapter(true) },
        dir => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 1.0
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
          if (headFail.status !== 1 || !parsePyReproDiags(headFail.stdout).some(d => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/tickets/adapter.py'), makeAdapter(false), 'utf8');
          const pass = runPyVerify(dir);
          return pass.status === 0 && parsePyReproDiags(pass.stdout).length === 0;
        },
      );
    }

    case 'binds_schema_map_repro_and_test': {
      const baseSpec = `canon 1.0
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
        { 'canon.toml': PY_TOML, 'specs/parcels.canon': baseSpec, 'src/parcels/schema.py': makeSchema(true) },
        dir => {
          initGitRepo(dir);
          mkdirSync(join(dir, '.canon'), { recursive: true });
          writeFileSync(join(dir, 'specs/parcels.canon'), `${baseSpec}${headExample}`, 'utf8');
          writeFileSync(
            join(dir, '.canon/task.canon'),
            `canon task 1.0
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
          if (headFail.status !== 1 || !parsePyReproDiags(headFail.stdout).some(d => d.code === 'E708')) return false;
          writeFileSync(join(dir, 'src/parcels/schema.py'), makeSchema(false), 'utf8');
          const pass = runPyVerify(dir);
          const testRes = runCanonCli(['test', '--json'], { cwd: dir, env: { CANON_PYTHON: resolvePythonExec() } });
          return (
            pass.status === 0 &&
            parsePyReproDiags(pass.stdout).length === 0 &&
            testRes.status === 0 &&
            parsePyReproDiags(testRes.stdout).length === 0
          );
        },
      );
    }

    default:
      return undefined;
  }
}
