# Reproducing the `limits` Bugs with Canon

This directory contains the complete runnable `.canon` specs and Python `SpecAdapter`s for the [case study](../../docs/case-studies/python-limits.md).

## Quickstart

```sh
python3 -m pip install limits hypothesis pydantic
npx @laros/canon check --config canon.toml
npx @laros/canon test --config canon.toml --area fixed_window
npx @laros/canon test --config canon.toml --area moving_window
npx @laros/canon test --config canon.toml --area sliding_window
```

Run against another backend (for example Redis):

```sh
CANON_LIMITS_STORAGE_URI="redis://localhost:6379" npx @laros/canon test --config canon.toml --area fixed_window
```
