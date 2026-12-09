"""Exercise the Python Canon runner against deliberate faults in SortedListAdapter."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


EXAMPLE = Path(__file__).resolve().parent
CLI = EXAMPLE.parents[1] / "src" / "cli" / "bin.ts"

MUTATIONS = {
    "drop duplicate on insert": (
        'return values.add(args["value"])',
        'if args["value"] not in values:\n                    values.add(args["value"])',
    ),
    "no-op insert": (
        'return values.add(args["value"])',
        "return None",
    ),
    "discard every copy": (
        'return values.discard(args["value"])',
        'while args["value"] in values:\n                    values.discard(args["value"])',
    ),
    "discard raises when absent": (
        'return values.discard(args["value"])',
        'return values.remove(args["value"])',
    ),
    "remove every copy": (
        'values.remove(args["value"])\n                except ValueError:',
        'values.remove(args["value"])\n                    while args["value"] in values:\n'
        '                        values.remove(args["value"])\n                except ValueError:',
    ),
    "remove succeeds when absent": (
        'return {"ok": False, "value": "missing_value"}',
        'return {"ok": True, "value": None}',
    ),
    "failed remove clears state": (
        'return {"ok": False, "value": "missing_value"}',
        'values.clear()\n                    return {"ok": False, "value": "missing_value"}',
    ),
    "pop uses absolute index": (
        'values.pop(args["index"])',
        'values.pop(abs(args["index"]))',
    ),
    "invalid pop returns a value": (
        'return {"ok": False, "value": "out_of_bounds"}',
        'return {"ok": True, "value": 0}',
    ),
    "left rank counts equals": (
        'return values.bisect_left(args["value"])',
        'return values.bisect_right(args["value"])',
    ),
    "right rank excludes equals": (
        'return values.bisect_right(args["value"])',
        'return values.bisect_left(args["value"])',
    ),
    "count collapses duplicates": (
        'return values.count(args["value"])',
        'return int(args["value"] in values)',
    ),
    "range excludes lower endpoint": (
        "(True, self.include_upper)",
        "(False, self.include_upper)",
    ),
    "range excludes upper endpoint": (
        "(True, self.include_upper)",
        "(True, False)",
    ),
    "range sorts its bounds": (
        'values.irange(args["lo"], args["hi"], (True, self.include_upper))',
        'values.irange(min(args["lo"], args["hi"]), max(args["lo"], args["hi"]))',
    ),
    "range reverses output": (
        '(True, self.include_upper)))',
        '(True, self.include_upper), reverse=True))',
    ),
    "projection reverses the list": (
        'return {"state": {"items": list(values)}}',
        'return {"state": {"items": list(reversed(values))}}',
    ),
    "count returns a fractional value": (
        'return values.count(args["value"])',
        'return values.count(args["value"]) + 0.5',
    ),
    "count returns a numeric string": (
        'return values.count(args["value"])',
        'return str(values.count(args["value"]))',
    ),
    "count returns booleans for zero and one": (
        'return values.count(args["value"])',
        'count = values.count(args["value"])\n                return bool(count) if count <= 1 else count',
    ),
}

RACY_INSERT = (
    '        with lock:\n            return {"action": call["action"], "result": self._apply(values, call)}',
    '''        if call["action"] == "add_value":
            before = list(values)
            time.sleep(0.001)
            values.clear()
            values.update([*before, call["args"]["value"]])
            return {"action": call["action"], "result": None}
        with lock:
            return {"action": call["action"], "result": self._apply(values, call)}''',
)


def mutate(source, mutation):
    original, replacement = mutation
    if source.count(original) != 1:
        raise ValueError(f"Expected exactly one mutation site for {original!r}")
    return source.replace(original, replacement, 1)


def run_case(adapter, spec, *flags):
    with TemporaryDirectory(prefix="canon-sortedlist-mutation-") as directory:
        workspace = Path(directory)
        (workspace / "specs").mkdir()
        (workspace / "specs" / "sorted_list.canon").write_text(spec, encoding="utf-8")
        (workspace / "adapter.py").write_text(adapter, encoding="utf-8")
        config = (EXAMPLE / "canon.toml").read_text(encoding="utf-8")
        (workspace / "canon.toml").write_text(config, encoding="utf-8")
        env = os.environ.copy()
        env.setdefault("CANON_PYTHON", sys.executable)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        env.pop("CANON_SORTEDLIST_MUTATE_RANGE", None)
        result = subprocess.run(
            ["bun", str(CLI), "test", "--json", *flags],
            cwd=workspace, env=env, capture_output=True, text=True, timeout=30,
        )

    diagnostics = json.loads(result.stdout) if result.stdout else []
    errors = [diag for diag in diagnostics if diag["severity"] == "error"]
    if result.returncode == 0 and not errors:
        return "survived", ""
    if result.returncode == 1 and errors and all(diag["code"] == "E506" for diag in errors):
        return "caught", errors[0]["message"]
    raise RuntimeError(f"Invalid test result (exit {result.returncode}): {result.stdout}{result.stderr}")


def main():
    adapter = (EXAMPLE / "adapter.py").read_text(encoding="utf-8")
    spec = (EXAMPLE / "specs" / "sorted_list.canon").read_text(encoding="utf-8")
    generated_only, separator, _ = spec.partition('\nexample "')
    if not separator:
        raise RuntimeError("Expected seeded examples at the end of the spec.")
    generated_only = generated_only.rstrip() + "\n"
    if run_case(adapter, spec)[0] != "survived" or run_case(adapter, generated_only)[0] != "survived":
        raise RuntimeError("The unmodified adapter must pass both controls.")

    def exercise(entry):
        name, mutation = entry
        modified = mutate(adapter, mutation)
        return name, run_case(modified, spec), run_case(modified, generated_only)

    survivors = []
    with ThreadPoolExecutor(max_workers=4) as pool:
        for name, seeded, generated in pool.map(exercise, MUTATIONS.items()):
            print(f"{name}: example-seeded {seeded[0]}, generated-only {generated[0]}", flush=True)
            if seeded[0] == "survived" or generated[0] == "survived":
                survivors.append(name)

    concurrent_control = run_case(adapter, spec, "--concurrency", "--runs", "40")
    if concurrent_control[0] != "survived":
        raise RuntimeError(f"The locked concurrency control failed: {concurrent_control[1]}")
    racy = mutate("import time\n" + adapter, RACY_INSERT)
    sequential = run_case(racy, spec, "--runs", "40")
    concurrent = run_case(racy, spec, "--concurrency", "--runs", "40")
    print(f"non-atomic insert: sequential {sequential[0]}, concurrent {concurrent[0]}", flush=True)
    if sequential[0] != "survived":
        raise RuntimeError(f"The race mutant must pass sequentially: {sequential[1]}")
    if concurrent[0] == "caught":
        print(concurrent[1], flush=True)
    else:
        survivors.append("non-atomic insert")

    if survivors:
        print("Surviving mutations:", ", ".join(survivors), flush=True)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
