# Literate Docs and Markdown

Write diff-neutral Markdown headings and checked prose blocks directly inside `.canon` files, and compile them into deterministic developer or end-user documentation with `--target markdown`.

Canon treats documentation as part of the checked specification rather than an unverified sidecar. Section headings (`#`, `##`, `###`) and `prose { ... }` / `pub prose { ... }` blocks live alongside types, rules, grids, actions, and laws, stay completely invisible to codegen, IR, and test seeds, and are validated for broken references and information leaks during `canon check`.

## Literate Headings and Prose Blocks

Use `#`, `##`, and `###` section headings to group declarations into readable chapters, and attach narrative text with `prose { ... }` (internal/developer) or `pub prose { ... }` (public/end-user):

```canon
canon 1.0

area billing

# Pricing Model

prose {
  Every workspace belongs to a single @[Plan].
  Compute monthly renewal totals with @[renewal_total] before charging a card.
}

pub enum Plan = free | pro | enterprise

pub rule renewal_total(plan: Plan, seats: Int) -> Int
  because "Charge per seat on paid plans and zero on the free plan."
  = match plan {
    | free => 0
    | pro => seats * 15
    | enterprise => seats * 40
  }

## Customer Summary

pub prose {
  Free workspaces are never billed. Paid plans scale linearly per seat,
  as shown in @["enterprise renewal"].
}

example "enterprise renewal"
  because "Verify enterprise pricing for 10 seats."
{
  expect renewal_total(enterprise, 10) == 400
}
```

### Diff-neutrality

Headings and prose blocks never affect:

- Semantic hashing, IR lowering, or `canon diff` structural comparisons.
- Generated TypeScript, JavaScript, Python, Rust, or JSON Schema artifacts.
- Property-test seeds, witness caches, or runtime execution.

`prose` and `workflow` are contextual keywords, so existing identifiers named `prose` remain valid outside block headers.

## Cross-References and Embeds

Inside `prose { ... }` and `pub prose { ... }`, Canon parses `@[target]` inline references and `@embed(target)` block embeds (skipping fenced code blocks and inline backtick code spans):

| Syntax                     | Resolves to                                              |
| -------------------------- | -------------------------------------------------------- |
| `@[Symbol]`                | Local type, rule, grid, action, query, const, view, port |
| `@[Owner.member]`          | Field, enum/union variant, lattice rung, port op, view   |
| `@[area::Symbol]`          | Exported symbol from a visible `use` / `reads` area      |
| `@[area::Owner.member]`    | Qualified member from a visible area                     |
| `@["example title"]`       | Local `example` block matched by exact title             |
| `@embed(Symbol)`           | Embeds the rendered definition or example inline         |
| `@embed("example title")`  | Embeds the full example block inline                     |

## Prose Verification (`E201`, `E320`, `E343`)

`canon check` validates every reference in `prose` and `pub prose` blocks against the resolved symbol graph:

| Code   | Condition                                                                                        |
| ------ | ------------------------------------------------------------------------------------------------ |
| `E201` | Reference target does not exist or belongs to an area not visible via `use` or `reads`.          |
| `E320` | `pub prose` references a `ghost` field, `ghost` state variable, or `ghost` rule.                 |
| `E343` | `pub prose` references a non-`pub` symbol, private `state.<field>`, or a `drop`ped `view` field. |

Internal `prose { ... }` blocks may freely document private helpers, `state.*` fields, and `ghost` observability because they are excluded from end-user (`audience = "user"`) output.

## Compiling with `--target markdown`

Generate deterministic Markdown directly from one or more `.canon` files (target alias: `md`):

```bash
# Default developer documentation in configured out_dir or gen_dir
canon codegen --target markdown

# Short alias for markdown
canon codegen --target md --out-dir docs/generated

# Emit end-user documentation using Rust API signatures
canon codegen --target markdown --audience user --doc-lang rust

# Emit both developer and end-user files
canon codegen --target markdown --audience both --doc-lang auto
```

| Flag                | Values                                   | Effect                                                                         |
| ------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| `--target markdown` | `markdown` or alias `md`                 | Runs the deterministic Markdown documentation emitter.                         |
| `--audience <mode>` | `dev`, `user`, `both`                    | Selects internal developer docs, public end-user docs, or both output streams. |
| `--doc-lang <lang>` | `auto`, `ts`, `js`, `python`, `rust`     | Sets the language used for rendered API signatures and type surfaces.          |
| `--out-dir <dir>`   | Relative path                            | Overrides output root for the current invocation.                              |

## Composable English and Multi-Language API Surfaces

The pure Core renderer (`src/core/markdown/`) emits structured chapters ordered deterministically from `specs/canon_targets/canon_markdown.canon` and verbalizes rule/grid/law contracts using Composable English idioms alongside exact target-language signatures:

- **`ts`**: TypeScript types, function signatures, and union/record shapes.
- **`js`**: ESM JavaScript signatures with JSDoc annotations.
- **`python`**: Python 3.12+ dataclasses, type annotations, and function signatures.
- **`rust`**: Rust Edition 2024 structs, enums, traits, and function signatures.

When `--doc-lang auto` (or `lang = "auto"`) is active, Canon infers each area's target language in strict priority order:

1. Explicit `[codegen.markdown.area_langs]` entry for that area.
2. Explicit global `[codegen.markdown] lang` setting (if not `"auto"`).
3. Owning target map in `[codegen.ts.areas]`, `[codegen.js.areas]`, `[codegen.python.areas]`, or `[codegen.rust.areas]`.
4. Nearest owning workspace package toolchain (`Cargo.toml` → `rust`, `pyproject.toml` → `python`, `tsconfig.json` → `ts`, `package.json`/`jsconfig.json` → `js`).
5. Project default target (falling back to `ts`).

## `[codegen.markdown]` Workspace and Monorepo Routing

Configure Markdown generation persistently in `canon.toml`:

```toml
[codegen.markdown]
audience = "both"
layout = "package"              # "repo" (default) | "package"
out_dir = "docs/spec"
user_out_dir = "docs/guide"
package_docs_dir = "docs"       # default: "docs"
auto_areas = true
lang = "auto"                   # "auto" | "ts" | "js" | "python" | "rust"
include_empty = false

[codegen.markdown.areas]
billing = "services/billing/docs"

[codegen.markdown.user_areas]
billing = "docs/public/billing"

[codegen.markdown.area_langs]
billing = "rust"
```

| Key                | Default  | Purpose                                                                                             |
| ------------------ | -------- | --------------------------------------------------------------------------------------------------- |
| `audience`         | `"dev"`  | `"dev"`, `"user"`, or `"both"`. When both target the same path, user output uses `<area>.user.md`.  |
| `layout`           | `"repo"` | `"repo"` writes under `out_dir`; `"package"` routes each area into its owning package's docs dir.   |
| `out_dir`          | unset    | Output root for developer docs when no higher-priority override applies.                            |
| `user_out_dir`     | unset    | Output root for end-user docs (falls back to `out_dir`).                                            |
| `package_docs_dir` | `"docs"` | Subdirectory inside an owning package root when `layout = "package"`.                               |
| `auto_areas`       | `false`  | When `true`, routes areas with a single `owns code` directory into that directory.                  |
| `areas`            | `{}`     | Explicit per-area developer output directory overrides.                                             |
| `user_areas`       | `{}`     | Explicit per-area end-user output directory overrides.                                              |
| `lang`             | `"auto"` | Global target-language API surface (`"auto"`, `"ts"`, `"js"`, `"python"`, or `"rust"`).             |
| `area_langs`       | `{}`     | Explicit per-area API surface language overrides (`"ts"`, `"js"`, `"python"`, or `"rust"`).         |
| `include_empty`    | `false`  | Emits headings for chapters with zero items when `true`.                                            |

For each area, output root selection follows the pure routing policy in `src/core/doc-routing.ts`:

1. CLI `--out-dir`
2. Explicit `[codegen.markdown.areas]` / `[codegen.markdown.user_areas]`
3. Owning workspace package + `package_docs_dir` (when `layout = "package"`)
4. Single `owns code` directory (when `auto_areas = true`)
5. `[codegen.markdown] out_dir` / `user_out_dir`
6. Project `gen_dir`

## Related Documentation

- [CLI and Manifest](./cli-and-manifest.md)
- [Grammar](./grammar.md)
- [Diagnostic Codes](./diagnostics.md)
- [Architecture](../ARCHITECTURE.md)
