export interface AdapterProgressReporter {
  onRunStart(): void;
  onRunOk(runIndex: number): void;
  onRunFail(runIndex: number, phase?: string): void;
}

export function formatProgressDuration(ms: number): string {
  return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${Math.max(1, Math.round(ms))}ms`;
}

/** Emits incremental stderr progress for slow adapter runs without disturbing stdout/JSON. */
export function createAdapterProgressReporter(params: {
  readonly enabled: boolean;
  readonly areaName: string;
  readonly adapterName: string;
  readonly totalRuns: number;
  readonly minRunMs?: number;
}): AdapterProgressReporter {
  const { enabled, areaName, adapterName, totalRuns } = params;
  if (!enabled || totalRuns <= 0) {
    return {
      onRunStart() {},
      onRunOk() {},
      onRunFail() {},
    };
  }
  const rawEnvMin = process.env.CANON_PROGRESS_MIN_MS?.trim();
  const envMin = rawEnvMin ? Number(rawEnvMin) : Number.NaN;
  const minRunMs = params.minRunMs ?? (Number.isFinite(envMin) && envMin >= 0 ? envMin : 1000);
  let headerPrinted = false;
  let runStartMs = Date.now();
  let lastEmitMs = Date.now();
  let hasFailed = false;

  const ensureHeader = (): void => {
    if (headerPrinted) return;
    headerPrinted = true;
    process.stderr.write(`${areaName} / ${adapterName}\n`);
  };

  return {
    onRunStart(): void {
      runStartMs = Date.now();
    },
    onRunOk(runIndex: number): void {
      if (hasFailed) return;
      const now = Date.now();
      const durMs = now - runStartMs;
      if (durMs >= minRunMs || now - lastEmitMs >= 2000) {
        ensureHeader();
        lastEmitMs = now;
        process.stderr.write(`  [${Math.min(runIndex, totalRuns)}/${totalRuns}] ok (${formatProgressDuration(durMs)})\n`);
      }
    },
    onRunFail(runIndex: number, phase = 'shrinking'): void {
      const now = Date.now();
      const durMs = now - runStartMs;
      if (hasFailed) return;
      hasFailed = true;
      if (durMs >= minRunMs || now - lastEmitMs >= 2000) {
        ensureHeader();
        lastEmitMs = now;
        process.stderr.write(
          `  [${Math.min(runIndex, totalRuns)}/${totalRuns}] fail (${formatProgressDuration(durMs)}) — ${phase}...\n`,
        );
      }
    },
  };
}
