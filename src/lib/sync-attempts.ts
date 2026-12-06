/**
 * Retry policy for the nightly sync, kept apart from bin/sync.ts so it can be tested
 * without a database or a provider.
 *
 * Two kinds of failure. An auth failure (expired link) pauses the connection as
 * 'login_required' until it is re-linked. Anything else (network, a provider 5xx) is
 * transient: it is retried within the run, the connection is left in 'error', and the
 * next run tries it again. 'error' must stay in SYNCABLE_STATUSES, or one bad night
 * stops the feed for good with nobody told (2026-11-20 to 2026-12-06).
 */

/** Connection statuses the nightly run attempts. 'login_required' is a deliberate pause. */
export const SYNCABLE_STATUSES = ["active", "error"] as const;

/** Email once when a connection has failed this many runs in a row. */
export const OUTAGE_ALERT_AT = 3;

export function shouldAlertOutage(consecutiveFailures: number): boolean {
  return consecutiveFailures === OUTAGE_ALERT_AT;
}

export function isAuthError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(401|403)\b|auth|forbidden|unauthor|login.required/i.test(msg);
}

export interface AttemptsOptions<T> {
  maxAttempts: number;
  delayMs: number;
  sleep: (ms: number) => Promise<void>;
  /** One full pass. Throws on a provider error. */
  once: (attempt: number) => Promise<T>;
  /** True when the result needs no further attempt (e.g. no bridge warnings left). */
  settled: (result: T) => boolean;
  onError?: (attempt: number, kind: "auth" | "transient", err: unknown) => void;
}

export interface AttemptsResult<T> {
  /** The last pass that returned, or null if every attempt threw. */
  last: T | null;
  /** Set when the final attempt threw an auth error. */
  authErr: unknown;
  /** Set when the final attempt threw anything else. */
  transientErr: unknown;
}

/** Run `once` up to maxAttempts times, delayMs apart, until it returns a settled result. */
export async function runAttempts<T>(o: AttemptsOptions<T>): Promise<AttemptsResult<T>> {
  let last: T | null = null;
  let authErr: unknown = null;
  let transientErr: unknown = null;
  for (let attempt = 1; attempt <= o.maxAttempts; attempt++) {
    authErr = null;
    transientErr = null;
    try {
      last = await o.once(attempt);
      if (o.settled(last)) break;
    } catch (e) {
      last = null;
      if (isAuthError(e)) authErr = e;
      else transientErr = e;
      o.onError?.(attempt, authErr ? "auth" : "transient", e);
    }
    if (attempt < o.maxAttempts) await o.sleep(o.delayMs);
  }
  return { last, authErr, transientErr };
}
