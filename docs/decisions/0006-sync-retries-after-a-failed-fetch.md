# 0006: The sync keeps retrying a connection after a failed fetch

2026-12-06. Found while cross-checking card charges: the SimpleFIN feed had no data after 2026-11-20.

## What happened
One "fetch failed" on 2026-11-20 set connection 7 to `status = 'error'`. The nightly run selected only
`status = 'active'`, so it never tried again. A non-auth failure also sent no email. The feed was dead for
16 days and nothing said so.

## Decision
- `error` is a syncable status. `SYNCABLE_STATUSES = ['active', 'error']` in `src/lib/sync-attempts.ts`.
  `login_required` stays excluded: that pause is deliberate and ends with a re-link.
- A non-auth failure gets the same three in-run attempts an auth failure already had.
- One email (`[ACCOUNTING] Feed down: <name>`) on the run where `consecutive_failures` reaches 3
  (`OUTAGE_ALERT_AT`). Not one per run: a week-long outage should not send seven emails.
- A successful sync already resets `status` and `consecutive_failures` (`syncOnce`), so recovery needs
  nothing new.

## Why not just widen the SELECT
That alone would retry forever in silence. The harm was the silence as much as the stop.

## Why extract the policy
`bin/sync.ts` could only be tested against a live database and provider. The retry loop now lives in
`runAttempts()` and is covered by `test/sync-attempts.test.ts` with fakes.

## Checked
Set connection 7 to `error` by hand, ran `npm run sync` from master at 26d4922: the run picked it up and
left it `active`, 0 failures (sync run 185).

## Still open
The fleet has no check that asks "when did the newest transaction arrive?". The 3-run email covers a
failing fetch; it does not cover a fetch that succeeds and returns nothing new.
