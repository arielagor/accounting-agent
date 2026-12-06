/**
 * Regression tests for the latched-off feed: on 2026-11-20 one "fetch failed" set the
 * SimpleFIN connection to status 'error'. The nightly run selected only 'active'
 * connections, so it never tried again, and no email went out. The feed sat dead for 16
 * days. A transient failure must be retried, in the run and on later runs, and a run of
 * failed nights must reach Ariel exactly once.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  OUTAGE_ALERT_AT,
  SYNCABLE_STATUSES,
  isAuthError,
  runAttempts,
  shouldAlertOutage,
} from "../src/lib/sync-attempts.js";

const noSleep = async () => {};

test("a connection left in 'error' is picked up again; a paused login is not", () => {
  assert.ok(SYNCABLE_STATUSES.includes("active"));
  assert.ok(SYNCABLE_STATUSES.includes("error"));
  assert.ok(!(SYNCABLE_STATUSES as readonly string[]).includes("login_required"));
});

test("a transient failure is retried within the run and a later success clears it", async () => {
  let calls = 0;
  const r = await runAttempts({
    maxAttempts: 3,
    delayMs: 0,
    sleep: noSleep,
    once: async () => {
      calls += 1;
      if (calls === 1) throw new Error("fetch failed");
      return "ok";
    },
    settled: () => true,
  });
  assert.equal(calls, 2);
  assert.equal(r.last, "ok");
  assert.equal(r.transientErr, null);
  assert.equal(r.authErr, null);
});

test("a failure on every attempt is reported as transient, not auth", async () => {
  let calls = 0;
  const r = await runAttempts({
    maxAttempts: 3,
    delayMs: 0,
    sleep: noSleep,
    once: async () => {
      calls += 1;
      throw new Error("fetch failed");
    },
    settled: () => true,
  });
  assert.equal(calls, 3);
  assert.ok(r.transientErr instanceof Error);
  assert.equal(r.authErr, null);
  assert.equal(r.last, null);
});

test("an auth failure on every attempt is reported as auth", async () => {
  const r = await runAttempts({
    maxAttempts: 3,
    delayMs: 0,
    sleep: noSleep,
    once: async () => {
      throw new Error("SimpleFIN 403 Forbidden");
    },
    settled: () => true,
  });
  assert.ok(r.authErr instanceof Error);
  assert.equal(r.transientErr, null);
});

test("an unsettled result is retried and the last one is returned", async () => {
  let calls = 0;
  const r = await runAttempts({
    maxAttempts: 3,
    delayMs: 0,
    sleep: noSleep,
    once: async () => {
      calls += 1;
      return calls;
    },
    settled: (n: number) => n >= 2,
  });
  assert.equal(calls, 2);
  assert.equal(r.last, 2);
});

test("it sleeps between attempts but not after the last", async () => {
  let sleeps = 0;
  await runAttempts({
    maxAttempts: 3,
    delayMs: 5,
    sleep: async () => {
      sleeps += 1;
    },
    once: async () => {
      throw new Error("fetch failed");
    },
    settled: () => true,
  });
  assert.equal(sleeps, 2);
});

test("an outage is emailed once, on the run that reaches the threshold", () => {
  assert.equal(shouldAlertOutage(OUTAGE_ALERT_AT - 1), false);
  assert.equal(shouldAlertOutage(OUTAGE_ALERT_AT), true);
  assert.equal(shouldAlertOutage(OUTAGE_ALERT_AT + 1), false);
});

test("a network failure is not mistaken for an auth failure", () => {
  assert.equal(isAuthError(new Error("fetch failed")), false);
  assert.equal(isAuthError(new Error("401 Unauthorized")), true);
});
