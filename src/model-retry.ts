/** Both legacy and current credit refusals are operator diagnostics. The
 * gateway did not return model output to correct on the next attempt. */
export function modelCorrectionHint(error?: string | null): string | undefined {
  return error && !/\bhttpStatus=402\b/.test(error) ? error : undefined;
}

/** Correctable output failures get two short, durable retries, not a network backoff.
 * The scheduler still owns each attempt: every call has a run and fresh
 * perception/state checks. Never retry internally in the provider or replay effects.
 */
export function modelRetryDelay(error: unknown, attempt: number, fallbackMs: number): number {
  if (error instanceof Error && (error as Error & { code?: string }).code === 'INVALID_OUTPUT') {
    if (attempt === 1) return 1000;
    if (attempt === 2) return 5000;
  }
  return fallbackMs;
}
