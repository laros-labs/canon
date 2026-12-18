import { DEFAULT_CANON_CONFIG, resolveEffectiveFcRuns, type VerificationConfig } from '../../src/core/index.ts';

export function liveFcRunsPrecedence(
  hasCli: boolean,
  hasAdapter: boolean,
  hasArea: boolean,
  hasGlobal: boolean,
): string {
  const verification: VerificationConfig = {
    ...DEFAULT_CANON_CONFIG.verification,
    fc_runs: hasGlobal ? 77 : DEFAULT_CANON_CONFIG.verification.fc_runs,
    areas: hasArea ? { demo: { fc_runs: 33 } } : {},
    adapters: hasAdapter ? { ad: { fc_runs: 11 } } : {},
  };
  const resolved = resolveEffectiveFcRuns({
    ...(hasCli ? { cliRuns: 5 } : {}),
    verification,
    areaName: 'demo',
    adapterNames: ['ad'],
  });
  if (resolved === 5) return 'fc_src_cli';
  if (resolved === 11) return 'fc_src_adapter';
  if (resolved === 33) return 'fc_src_area';
  if (hasGlobal && resolved === 77) return 'fc_src_global';
  return 'fc_src_default';
}
