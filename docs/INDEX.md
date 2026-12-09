# Canon Overview

Canon is an executable specification language for checking TypeScript and Python implementations against typed rules and state models.

A Canon spec describes decisions, state transitions, and properties in a `.canon` file. Canon checks finite decisions for gaps and overlaps and can generate an oracle that compares a live implementation with the spec.

## Start here

Follow [Getting Started](./GETTING_STARTED.md) to check a decision grid and bind a function. Use the [CLI and Manifest](./reference/cli-and-manifest.md) reference to configure a workspace.

## Verify an implementation

Use `canon check` for static checks and spec examples. Use `canon test` to run generated laws, check bound functions, and compare stateful implementations through adapters. The [testing guide](./TESTING_AND_ADAPTERS.md) covers adapter methods, wire conversion, and replay.

## Control changes

Use `canon diff` to review changes to spec symbols and decision outcomes. The [task workflow](./TASK_WORKFLOW.md) adds scoped changes and red-to-green repros to a coding workflow.

## Explore Canon

- [Canon Reference](./SPECIFICATION.md) links to grammar, semantics, diagnostics, and CLI options.
- [Canon Architecture](./ARCHITECTURE.md) describes the compiler and target plugins.
- [Canon Roadmap](./ROADMAP.md) covers shipped features and planned backends.
- [Python Rate Limits](./case-studies/python-limits.md) shows how a synthetic clock exposed disagreements in a rate limiter.
