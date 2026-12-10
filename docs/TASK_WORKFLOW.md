# Task Workflow and Hooks

Use task contracts and tool hooks to scope changes and verify them against a Git baseline.

## Install the hook

`canon hook pre-tool` reads tool-call JSON from stdin (`Edit`, `Write`, `MultiEdit`, `edit_file`, `write_file`, `Bash`, `run_command`), normalizes relative/symlinked paths, and enforces protections before tools mutate disk.

Install the standalone native binary (`curl -fsSL https://github.com/laros-labs/canon/releases/latest/download/install.sh | sh`) or install Canon globally (`bun install -g @laros/canon` / `npm i -g @laros/canon`) — with ~12 ms hook latency on the native AOT binary and zero `npx` startup overhead — even in Python repos with no `node_modules/`. Run `canon skill install` to wire the offline coding-agent skill into `.agents/skills/` and `.claude/skills/`. (For project-local installs, use `bunx canon` or `./node_modules/.bin/canon`.)

### Antigravity (`.agents/hooks.json`)

```json
{
  "canon-spec-lock": {
    "PreToolUse": [
      {
        "matcher": "edit_file|write_file|run_command",
        "hooks": [
          {
            "type": "command",
            "command": "canon hook pre-tool --format antigravity",
            "timeout": 5
          }
        ]
      }
    ]
  }
}
```

When `--format antigravity` is passed or when stdin carries an Antigravity `PreToolUse` envelope (`{ hookEventName: "PreToolUse", toolCall: { name, args } }`), the CLI prints `{"decision":"allow"}` or `{"decision":"deny","reason":"..."}` to stdout with exit `0`.

### Claude Code (`.claude/settings.json`)

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Edit|Write|MultiEdit|Bash",
        "hooks": [
          {
            "type": "command",
            "command": "canon hook pre-tool"
          }
        ]
      }
    ]
  }
}
```

In Claude Code format, blocked calls write the explanation to stderr (truncated at `[governance].max_hook_output_lines`, default `40`) and exit with code `2`.

### What the Hook Blocks

- **Protected specs & manifests**: Without an active `.canon/task.canon` contract (or explicit `CANON_SPEC_UNLOCK=1` / `CANON_DECISION_UNLOCK=<id>` / `--decision <id>`), edits or shell writes to `<specs_dir>/**`, `*.canon`, `canon.toml`, and `*.known.json` are blocked.
- **Active task tamper lock**: While `.canon/task.canon` exists, `.canon/task.canon`, `*.task.canon`, `canon.toml`, and `*.known.json` cannot be self-modified by the agent unless `CANON_TASK_UNLOCK=1` is explicitly set.
- **Heredoc-aware shell inspection**: Shell heredocs are parsed so read-only commands containing comparison operators like `>=` or spec text pass cleanly, while shell redirections (`cat <<'EOF' > specs/a.canon`) and interpreter write heredocs targeting protected paths are blocked as a guardrail against accidental or lazy agent edits.
- **Hook bypass attempts**: `git commit --no-verify`, `-n`, `HUSKY=0`, and `git -c core.hooksPath=...` are always blocked.

## Scaffold a contract

Scaffold `.canon/task.canon` before starting a non-trivial change:

```bash
# Bugfix (compact contract; preservation checks are enabled by default)
canon task init bugfix "Reject negative balance holds" --area payments --draft

# Feature (explicit allow_spec and allow_code scopes)
canon task init feature "Add sliding window rate cap" \
  --area limits \
  --allow-spec "+rule limits, limits::hit" \
  --allow-code "owns(limits), tests/" \
  --concurrency

# Refactor (semantics locked: zero diff between base and HEAD specs)
canon task init refactor "Extract rate-limiter bucket helper" --area limits
```

See the [command reference](./reference/task-contracts.md#commands) for all scaffold options.

## Scope a bugfix

All preservation checks (`preserve_laws`, `preserve_invariants`, `preserve_examples`, `no_wildcard_absorptions`, `forbid_reimplementation`) default to `true`, so a bugfix contract only needs to declare what changes:

```canon
canon task 0.8

task bugfix "Reset review when new commit is pushed" {
  base: "origin/main"

  scope {
    allow_spec: [merge_gate::push_commit, +example merge_gate]
    allow_code: [owns(merge_gate), "tests/merge_gate/"]
  }

  repro {
    example merge_gate::"new commit after approval blocks merge" on spec
  }

  expect_diff {
    must_modify: [merge_gate::push_commit]
  }

  verify {
    areas: [merge_gate]
    draft: true
  }
}
```

With an active contract, the hook checks proposed edits to protected specs against the baseline. Scope and preservation failures can block the edit.

## Blind-to-code adapter pattern

Locking `specs/` stops an implementation agent from weakening the spec, but if the *same* agent writes a stateful `SpecAdapter`, it can still fudge `project()` to make a buggy implementation pass.

Close that loop by separating authoring roles:

1. **Human or spec/tester agent** writes the `.canon` spec and the `SpecAdapter` against the public API boundary (without reading the implementation internals).
2. **Implementation agent** works under `.canon/task.canon` with `allow_code: [owns(<area>)]`—excluding both `specs/` and the adapter directory—so it can only edit production code to make `canon task verify` pass.
3. For pure rules (`binds fn`) and schemas (`binds schema`), no adapter is needed at all.

## Verify and finish

Inspect the scope with `canon task status`. Run `canon task context` to find callables and target exports that match the types used in the task. Use `--all` for the full reuse catalog.

For a bugfix, replace the scaffold's example name with an example that fails against the base ref. Add `on adapter("memory")` if the example needs to exercise a named TypeScript or Python adapter. With the fix in place, run verification.

```bash
canon task verify
canon task finish
```

Both commands run verification. On success, `finish` removes the task contract and prints commit trailers.

See [Task Contracts](./reference/task-contracts.md) for mode rules, repro targets, decision governance, and supported command options.
