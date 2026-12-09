---
title: Canon Overview
description: Executable specification language for checking TypeScript and Python implementations against typed rules and state models.
---

# Canon Overview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://docs.laros.systems/headers/canon-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="https://docs.laros.systems/headers/canon-light.svg" />
  <img alt="Canon — Catch missing cases before your code runs." src="https://docs.laros.systems/headers/canon-light.svg" width="1200" height="300" />
</picture>

A decision grid with a missing row fails `canon check`, and Canon prints the exact input combination you forgot. Point `canon test` at a TypeScript or Python adapter and Canon shrinks failing multi-step sequences to minimal counterexamples.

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
