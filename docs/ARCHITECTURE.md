# Canon Architecture

Canon separates parsing and verification from target-specific code analysis and test execution.

## Compiler pipeline

```mermaid
flowchart TD
  S["Canon specs"] --> P["Lexer and parser"]
  P --> T["Name resolution and type checking"]
  T --> D["Decision coverage checks"]
  T --> IR["Core IR"]
  IR --> EX["Example evaluator"]
  IR --> O["TypeScript or Python oracle"]
  O --> F["Tests against bound code"]
  T --> B["Target boundary and binding checks"]
```

## Target-independent core

The core parses, formats, and typechecks specs. It checks purity, resolves generics, and uses symbolic pattern matrices for finite decision coverage. The lowered intermediate representation supports example evaluation, bounded reachability checks, and target code generation.

The core also provides semantic diffs, contract parsing, scope and reuse checks, and hook rule evaluation. It has no Node, Bun, or TypeScript compiler imports.

## Target plugins

| Target     | Generated oracle       | Analysis and execution                                                  |
| ---------- | ---------------------- | ----------------------------------------------------------------------- |
| TypeScript | `<area>.oracle.gen.ts` | TypeScript compiler API, schema bindings, and fast-check                |
| Python     | `<area>_oracle_gen.py` | Python standard-library AST, Pydantic and enum bindings, and Hypothesis |

`CanonEmitter` defines the public pluggable code generation interface—Canon uses the same emitter API internally for its TypeScript and Python targets, so additional languages (such as Rust, Go, or Kotlin) can plug into the same pipeline. `CanonTargetPlugin` defines target-specific analysis. The CLI handles filesystem access, module loading, test scheduling, and subprocesses. It runs as a standalone native AOT binary (~9–12ms startup) or on Node.js 22+ and Bun.

## Canon's own specs

The repository uses four executable specs to verify the compiler and CLI against live implementations.

| Spec                                           | Coverage                                               |
| ---------------------------------------------- | ------------------------------------------------------ |
| [Compiler core](../specs/canon_core.canon)     | Parsing, resolution, checking, and the core runtime    |
| [Target plugins](../specs/canon_targets.canon) | Bindings, codecs, boundary checks, and runners         |
| [CLI](../specs/canon_cli.canon)                | Workspace discovery, diffs, governance, and test slots |
| [Task contracts](../specs/canon_task.canon)    | Scope, preservation, repros, and reuse                 |

See the [language reference](./reference/language-and-types.md) and [testing guide](./TESTING_AND_ADAPTERS.md) for user-facing behavior.
