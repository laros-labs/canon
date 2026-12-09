# Verification Diagnostics

Look up Canon diagnostics for state checks, bindings, governance, and task contracts.

## State and verification

| Code | Meaning |
| --- | --- |
| `E401` | Example failed |
| `E402` | Example called an action whose requirements failed |
| `E403` | Generated Python law failed or could not decode a value |
| `E404` | Required construct outside the static Alloy subset |
| `E405` | Dead action |
| `W406` | Vacuous law |
| `E407` | Dangling entity reference |
| `E408` | Assume references mutable state |
| `E410` | Atom bound exceeded |
| `W411` | Example requires an external function during testing |
| `W412` | Possibly dead action |
| `W413` | Law outside the static Alloy subset |
| `W414` | Draft statement hole hit |
| `W415` | Cartesian law quantifier product |

## Bindings and boundaries

| Code | Meaning |
| --- | --- |
| `E501` | Missing bound export |
| `E502` | Bound schema shape mismatch |
| `W503` | Schema refinement could not be verified |
| `E504` | Unauthorized area import |
| `E505` | Foreign enum branching |
| `E506` | Oracle mismatch |
| `E507` | Impure rule bind |
| `E508` | Unbound owned enum |
| `E509` | Unmapped entity or atom handle |
| `E510` | Missing adapter capability |
| `E511` | Sibling boundary violation |
| `E512` | Package boundary violation |
| `E513` | Banned call violation |
| `W514` | File size exceeded |
| `W515` | Duplicate implementation |

## Governance and tasks

| Code | Meaning |
| --- | --- |
| `E701` | Unapproved spec change |
| `W702` | Superseded decision ref |
| `E703` | Invalid task contract |
| `E704` | Task scope violation |
| `E705` | Task weakening violation |
| `E706` | Task incomplete diff |
| `E707` | Repro already passes on base |
| `E708` | Repro fails on head |
| `E709` | Reimplemented existing symbol |

## Reserved codes

The diagnostic type reserves `W409` for Alloy integer saturation and `E601`, `E602`, `E603`, `E604`, and `W605` for the planned known-failures ledger.

See [Diagnostic Codes](./diagnostics.md) for the diagnostic structure and compiler codes.
