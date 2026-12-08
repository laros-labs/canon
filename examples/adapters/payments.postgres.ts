export const paymentsPostgresAdapter = {
  name: 'postgres',
  async init(_atoms: unknown, _handles: unknown) {
    return { connectionTag: 'payments-postgres' };
  },
  async step(_driver: unknown, _call: unknown, _handles: unknown) {
    return { status: 'ok' as const };
  },
  async project(_driver: unknown, _handles: unknown) {
    return { entities: { Hold: new Map() }, state: {} };
  },
  async hydrate(_state: unknown, _handles: unknown) {
    return { connectionTag: 'payments-postgres' };
  },
};
