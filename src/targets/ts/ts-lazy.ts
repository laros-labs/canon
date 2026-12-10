import ts from 'typescript';

/** Returns Canon's pinned `typescript` 5.x compiler API (bundled into AOT workers and resolved from Canon's own dependencies in npm builds). */
export function getTypeScript(): typeof ts {
  return ts;
}
