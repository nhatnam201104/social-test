export type HealthStatus = 'ok' | 'degraded';

export interface DependencyCheckResult {
  status: 'up' | 'down';
  latencyMs: number;
  error?: string;
}

export interface HealthPayload {
  service: string;
  status: HealthStatus;
  timestamp: string;
  checks?: Record<string, DependencyCheckResult>;
}

export interface ReadinessResult {
  ok: boolean;
  httpStatus: 200 | 503;
  payload: HealthPayload;
}

export type HealthCheckFn = () => Promise<void> | void;

export function createLivenessPayload(service: string): HealthPayload {
  return {
    service,
    status: 'ok',
    timestamp: new Date().toISOString(),
  };
}

async function runSingleCheck(fn: HealthCheckFn, timeoutMs: number): Promise<DependencyCheckResult> {
  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Check timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);

    return {
      status: 'up',
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : 'Unknown dependency error',
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function runReadinessChecks(
  service: string,
  checks: Record<string, HealthCheckFn>,
  timeoutMs = 2000,
): Promise<ReadinessResult> {
  const entries = Object.entries(checks);
  const settled = await Promise.all(
    entries.map(async ([name, fn]) => [name, await runSingleCheck(fn, timeoutMs)] as const),
  );

  const checkResults: Record<string, DependencyCheckResult> = {};
  let allUp = true;
  for (const [name, result] of settled) {
    checkResults[name] = result;
    if (result.status !== 'up') {
      allUp = false;
    }
  }

  return {
    ok: allUp,
    httpStatus: allUp ? 200 : 503,
    payload: {
      service,
      status: allUp ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      checks: checkResults,
    },
  };
}
