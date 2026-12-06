/**
 * Nightly read-only transaction sync. Acquires a node lock, loads .env, and for
 * each syncable connection: lists accounts (upsert), pulls transactions incrementally
 * and UPSERTs them (idempotent by dedup_key — re-runs never double-ingest). An
 * auth-class failure (expired link) or an aggregator warning (e.g. a bank needing
 * re-auth) is retried MAX_ATTEMPTS times before that ONE connection is paused /
 * escalated by email; other connections still sync. Reconciliation runs in the
 * close (period-scoped), not here.
 *
 * Task: \Accounting\NightlySync   Usage: node --import tsx bin/sync.ts [--url <conn>]
 */
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { loadEnv } from "../src/lib/env.js";
import { openSql, type Sql } from "../src/core/db.js";
import { acquireLock } from "../src/lib/lock.js";
import { configureLogDir, log, warn, error } from "../src/lib/log.js";
import { decryptSecret } from "../src/lib/token-store.js";
import { getProvider, type ProviderName } from "../src/providers/index.js";
import { buildMailCoreTransport, MAIL_SYSTEMS } from "../src/lib/digest.js";
import type { ProviderTransaction } from "../src/core/types.js";
import { OUTAGE_ALERT_AT, SYNCABLE_STATUSES, runAttempts, shouldAlertOutage } from "../src/lib/sync-attempts.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

interface ConnRow {
  id: number;
  tenant_id: string;
  provider: string;
  institution_name: string | null;
  access_token_enc: string;
  sync_cursor: string | null;
}

async function escalate(env: Record<string, string>, subject: string, body: string): Promise<void> {
  try {
    if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) {
      warn("escalation not sent (SMTP not configured):", subject);
      return;
    }
    const transport = buildMailCoreTransport(MAIL_SYSTEMS.syncEscalation);
    await transport.sendMail({
      from: env.DIGEST_FROM ?? env.SMTP_USER,
      to: env.DIGEST_TO ?? env.SMTP_USER,
      subject,
      text: body,
    });
  } catch (e) {
    warn("escalation email failed:", e instanceof Error ? e.message : String(e));
  }
}

async function upsertAccounts(sql: Sql, conn: ConnRow, accessToken: string): Promise<Map<string, number>> {
  const provider = getProvider(conn.provider as ProviderName);
  const accounts = await provider.listAccounts(accessToken);
  const map = new Map<string, number>();
  for (const a of accounts) {
    const [row] = await sql<{ id: number }[]>`
      INSERT INTO acct_source_accounts
        (connection_id, tenant_id, provider_account_id, name, mask, type, subtype, currency)
      VALUES (${conn.id}, ${conn.tenant_id}, ${a.providerAccountId}, ${a.name}, ${a.mask ?? null},
              ${a.type ?? null}, ${a.subtype ?? null}, ${a.currency})
      ON CONFLICT (connection_id, provider_account_id) DO UPDATE SET name = EXCLUDED.name
      RETURNING id`;
    map.set(a.providerAccountId, row!.id);
  }
  return map;
}

async function upsertTxn(
  sql: Sql,
  conn: ConnRow,
  accountId: number,
  t: ProviderTransaction,
): Promise<"added" | "modified"> {
  const dedupKey = t.providerTxnId;
  const existing = await sql<{ id: number }[]>`
    SELECT id FROM acct_transactions_raw
    WHERE tenant_id = ${conn.tenant_id} AND provider = ${conn.provider} AND dedup_key = ${dedupKey}`;
  if (existing.length > 0) {
    await sql`
      UPDATE acct_transactions_raw SET
        amount_cents = ${t.amountCents}, pending = ${t.pending}, posted_date = ${t.postedDate},
        description_raw = ${t.description}, merchant_name = ${t.merchantName},
        category_provider = ${t.categoryProvider}, raw_json = ${sql.json(t.raw as Parameters<typeof sql.json>[0])}
      WHERE id = ${existing[0]!.id}`;
    return "modified";
  }
  await sql`
    INSERT INTO acct_transactions_raw
      (source_account_id, tenant_id, provider, provider_txn_id, dedup_key, amount_cents,
       currency, posted_date, authorized_date, pending, description_raw, merchant_name, category_provider, raw_json)
    VALUES (${accountId}, ${conn.tenant_id}, ${conn.provider}, ${t.providerTxnId}, ${dedupKey}, ${t.amountCents},
            ${t.currency}, ${t.postedDate}, ${t.authorizedDate}, ${t.pending}, ${t.description},
            ${t.merchantName}, ${t.categoryProvider}, ${sql.json(t.raw as Parameters<typeof sql.json>[0])})`;
  return "added";
}

const COMMITMENTS = join(homedir(), ".claude", "scripts", "commitments.mjs");
const REAUTH_TAG = "SimpleFIN Bridge re-auth";

/**
 * Hand a flagged bank to Claude instead of emailing Ariel (Ariel, 2026-11-02: "instead of
 * emailing me ... just log in and reconnect it for me"). The Bridge sign-in form has a robot
 * check, so this cannot run headless from the cron; it becomes an open commitment that every
 * Claude session sees on its first prompt, and Claude fixes it in Ariel's real Chrome.
 * Returns true when the hand-off is recorded (new or already open), false if it failed.
 */
function queueBridgeReauth(warnings: string[]): boolean {
  const list = spawnSync(process.execPath, [COMMITMENTS], { encoding: "utf8", timeout: 30_000 });
  if (list.status !== 0) return false;
  if (list.stdout.split(/\r?\n/).some((l) => / open /.test(l) && l.includes(REAUTH_TAG))) return true;
  const text =
    `${REAUTH_TAG}: ${warnings.join(" | ")}. In Chrome sign in at beta-bridge.simplefin.org as ariel@agor.me ` +
    `(magic link: accounting-agent scripts/agorme-mail.mjs link "from:simplefin"), click Adjust on each non-OK ` +
    `institution, choose the EMAIL code option and read it from gmail.mjs; then confirm the warning is gone. ` +
    `Ask Ariel only if the bank wants his password.`;
  const add = spawnSync(
    process.execPath,
    [COMMITMENTS, "add", text, "--project", root.replace(/\\/g, "/"), "--waiting", "nothing, do next"],
    { encoding: "utf8", timeout: 30_000 },
  );
  return add.status === 0;
}

/** Attempts per connection before anything is emailed (first run + 2 retries). */
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = Number(process.env.SYNC_RETRY_DELAY_MS ?? 3 * 60 * 1000);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** One full pass over a connection. Throws on provider errors; returns bridge warnings. */
async function syncOnce(
  sql: Sql,
  conn: ConnRow,
  accessToken: string,
  sinceCursor: string | null,
): Promise<{ added: number; modified: number; warnings: string[] }> {
  let added = 0;
  let modified = 0;
  const acctMap = await upsertAccounts(sql, conn, accessToken);
  const provider = getProvider(conn.provider as ProviderName);
  let cursor = sinceCursor ?? conn.sync_cursor;
  const warnings: string[] = [];
  for (;;) {
    const page = await provider.syncTransactions(accessToken, cursor);
    // A per-institution re-auth prompt rides along a 200 OK: the aggregator keeps
    // serving the healthy institutions, so without this the connection stays
    // 'active' while one bank quietly stops delivering. Collect, then escalate.
    for (const w of page.warnings ?? []) {
      if (!warnings.includes(w)) warnings.push(w);
    }
    for (const t of [...page.added, ...page.modified]) {
      const accountId = acctMap.get(t.providerAccountId);
      if (!accountId) continue; // txn for an account we couldn't map; skip safely
      const r = await upsertTxn(sql, conn, accountId, t);
      if (r === "added") added += 1;
      else modified += 1;
    }
    for (const removedId of page.removed) {
      await sql`UPDATE acct_transactions_raw SET superseded_at = now()
        WHERE tenant_id = ${conn.tenant_id} AND provider = ${conn.provider} AND provider_txn_id = ${removedId}`;
    }
    cursor = page.nextCursor;
    if (!page.hasMore) break;
  }
  await sql`UPDATE acct_connections SET sync_cursor = ${cursor}, last_synced_at = now(),
    status = 'active', consecutive_failures = 0 WHERE id = ${conn.id}`;
  log(`connection ${conn.id} (${conn.institution_name ?? conn.provider}) synced`);
  return { added, modified, warnings };
}

async function main(): Promise<void> {
  const env = loadEnv(join(root, ".env"));
  configureLogDir(join(root, "logs"));
  const url = arg("--url") ?? env.ACCT_DB_URL;
  if (!url) {
    error("ACCT_DB_URL not set");
    process.exit(1);
  }
  // --since YYYY-MM-DD backfills from that date (overrides the stored cursor this run).
  const sinceArg = arg("--since");
  const sinceCursor = sinceArg
    ? String(Math.floor(new Date(sinceArg + "T00:00:00Z").getTime() / 1000))
    : null;
  const lock = acquireLock(join(root, "logs", "sync.lock"), 30 * 60 * 1000);
  if (!lock.acquired) {
    log("another sync holds the lock; exiting");
    return;
  }
  const sql = openSql(url);
  const [run] = await sql<{ id: number }[]>`INSERT INTO acct_sync_runs DEFAULT VALUES RETURNING id`;
  let added = 0;
  let modified = 0;
  let escalations = 0;

  try {
    const conns = await sql<ConnRow[]>`
      SELECT id, tenant_id, provider, institution_name, access_token_enc, sync_cursor
      FROM acct_connections WHERE status IN ${sql([...SYNCABLE_STATUSES])}`;
    for (const conn of conns) {
      let accessToken: string;
      try {
        accessToken = decryptSecret(conn.access_token_enc);
      } catch (e) {
        error(`connection ${conn.id}: decrypt failed (wrong INTEGRATION_ENC_KEY?)`, e instanceof Error ? e.message : "");
        await escalate(env, `[ACCOUNTING] Decrypt failed for connection ${conn.id}`, "Cannot decrypt the stored access token. Has INTEGRATION_ENC_KEY changed?");
        escalations += 1;
        continue;
      }
      // Self-heal before escalating: a flagged institution or an auth blip is retried
      // MAX_ATTEMPTS times, RETRY_DELAY_MS apart, and only a problem that survives
      // every attempt is emailed. Re-runs are idempotent (dedup_key), so retrying is safe.
      const name = conn.institution_name ?? "connection " + conn.id;
      const { last, authErr, transientErr } = await runAttempts<string[]>({
        maxAttempts: MAX_ATTEMPTS,
        delayMs: RETRY_DELAY_MS,
        sleep,
        once: async (attempt) => {
          const r = await syncOnce(sql, conn, accessToken, sinceCursor);
          added += r.added;
          modified += r.modified;
          // We deliberately re-request the full 90-day window every run, so the bridge's
          // "date range exceeds limit ... and was capped" notice is expected and benign.
          const flagged = r.warnings.filter((w) => !/exceeds limit of \d+ days/i.test(w));
          for (const w of flagged) warn(`connection ${conn.id} attempt ${attempt}/${MAX_ATTEMPTS}: ${w}`);
          return flagged;
        },
        settled: (flagged) => flagged.length === 0,
        onError: (attempt, kind, e) =>
          warn(
            `connection ${conn.id} attempt ${attempt}/${MAX_ATTEMPTS}: ${kind === "auth" ? "auth failure" : "sync error"}`,
            e instanceof Error ? e.message : String(e),
          ),
      });
      const actionable = last ?? [];
      const tried = `Tried ${MAX_ATTEMPTS} times, ${RETRY_DELAY_MS / 60000} min apart, before sending this.`;

      // A network or provider failure is not a reason to stop trying: the connection stays
      // syncable and the next run picks it up. Ariel hears once, when it has failed
      // OUTAGE_ALERT_AT runs in a row.
      if (transientErr) {
        const msg = transientErr instanceof Error ? transientErr.message : String(transientErr);
        const [row] = await sql<{ consecutive_failures: number }[]>`
          UPDATE acct_connections SET status = 'error',
            consecutive_failures = consecutive_failures + 1 WHERE id = ${conn.id}
          RETURNING consecutive_failures`;
        const failures = row?.consecutive_failures ?? 0;
        error(`connection ${conn.id}: sync failed (${failures} run(s) in a row), will retry next run`, msg);
        if (shouldAlertOutage(failures)) {
          await escalate(
            env,
            `[ACCOUNTING] Feed down: ${name}`,
            `The sync has failed ${OUTAGE_ALERT_AT} runs in a row. ${tried}\n\nLast error: ${msg}\n\n` +
              `It keeps retrying every run and this is the only email about it. No data is lost: ` +
              `the next good sync re-reads the full window.`,
          );
          escalations += 1;
        }
        continue;
      }

      if (authErr) {
        await sql`UPDATE acct_connections SET status = 'login_required',
          consecutive_failures = consecutive_failures + 1 WHERE id = ${conn.id}`;
        await escalate(
          env,
          `[ACCOUNTING] Re-link required: ${name}`,
          `The connection expired. ${tried}\n\nGet a new setup token at https://bridge.simplefin.org, then:\n  npm run link -- --reconnect ${conn.id} --setup-token <TOKEN>\nNo data was lost; the next sync resumes from the last cursor.`,
        );
        escalations += 1;
        warn(`connection ${conn.id}: auth failure after ${MAX_ATTEMPTS} attempts -> paused, escalated`);
      }
      // A bank flagged at the Bridge goes to Claude, not to Ariel's inbox. The email below
      // is only the fallback for when the hand-off itself could not be recorded.
      if (!authErr && actionable.length > 0 && conn.provider === "simplefin" && queueBridgeReauth(actionable)) {
        log(`connection ${conn.id}: bridge re-auth handed to Claude (commitment): ${actionable.join(" | ")}`);
      } else if (!authErr && actionable.length > 0) {
        await escalate(
          env,
          `[ACCOUNTING] Aggregator warning: ${name}`,
          `The sync succeeded, but the aggregator still flags these institutions. ${tried}\n` +
            `Accounts at these institutions may be silently returning no new transactions:\n\n` +
            actionable.map((w) => `  - ${w}`).join("\n") +
            `\n\nFix it at the bridge, not here: the bank's login lives inside SimpleFIN.\n` +
            `  1) Sign in at https://bridge.simplefin.org\n` +
            `  2) Open the flagged institution and re-authenticate it (bank login / MFA)\n` +
            `The next sync picks it up; no re-link of connection ${conn.id} is needed.`,
        );
        escalations += 1;
      }
    }
    await sql`UPDATE acct_sync_runs SET finished_at = now(), added = ${added}, modified = ${modified}, escalations = ${escalations} WHERE id = ${run!.id}`;
    log(`sync done: +${added} added, ${modified} modified, ${escalations} escalations`);
  } catch (e) {
    await sql`UPDATE acct_sync_runs SET finished_at = now(), error = ${e instanceof Error ? e.message : String(e)} WHERE id = ${run!.id}`;
    error("sync crashed:", e instanceof Error ? e.message : String(e));
  } finally {
    await sql.end({ timeout: 5 });
    lock.release();
  }
}

main().catch((e) => {
  error("sync fatal:", e instanceof Error ? e.message : String(e));
  process.exit(1);
});
