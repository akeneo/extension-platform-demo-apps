import type { Subscription } from '@prisma/client';
import { db } from '../lib/db';
import { getQueueDepth } from '../lib/queue';
import * as eventPlatform from './eventPlatformClient';
import { akeneoTokenProvider } from './akeneoTokenProvider';
import { recordActivity, type ActivitySource } from './subscriptionActivity';
import { publicBaseUrl } from '../lib/publicUrl';

const log = {
  info: (message: string) => console.log(`[recovery] ${message}`),
  warn: (message: string) => console.warn(`[recovery] ${message}`),
  error: (message: string) => console.error(`[recovery] ${message}`),
};

// Recovery of a suspended subscription, in three moves:
//   1. know it is suspended — a status notification pushed by the platform
//      (/webhook/notifications), or the supervisor's own polling when that
//      notification was missed (typically: the app was down when it was sent);
//   2. resume it once the app can take events again — the public endpoint
//      answers and the queue has room — with a growing backoff;
//   3. replay what the platform captured meanwhile (kept 10 days), then follow
//      the replay to its end.
// Every decision is written to the subscription journal.

function flag(name: string, fallback: boolean): boolean {
  const value = (process.env[name] ?? '').toLowerCase();
  if (!value) return fallback;
  return !['false', '0', 'off', 'no'].includes(value);
}

export const AUTO_RECOVERY_ENABLED = flag('AUTO_RECOVERY_ENABLED', true);
export const AUTO_REPLAY_ENABLED = flag('AUTO_REPLAY_ENABLED', true);
// Recreate the subscription when the platform no longer knows it (deleted).
const AUTO_RECREATE = flag('AUTO_RECREATE', false);

// Queue depth (ready + waiting retries) above which the app is not considered
// ready to take events again.
const RECOVERY_MAX_BACKLOG = Math.max(0, Number(process.env.RECOVERY_MAX_BACKLOG ?? 500));

// Delay before each resume attempt; the last one repeats. The first attempt
// waits a minute so a flapping endpoint gets a chance to settle.
const RESUME_BACKOFF_MS = [60_000, 120_000, 300_000, 900_000, 1_800_000];

// A subscription that stays active this long after a resume is considered
// stable: the backoff starts over at the next suspension. Before that, a new
// suspension continues the backoff where it was (circuit breaker against a
// resume → suspend → resume loop).
const STABLE_AFTER_MS = 30 * 60_000;

// "After you create or update a subscription, it can take several minutes to
// become fully active" — the replay waits that long after a resume.
const REPLAY_DELAY_MS = Math.max(0, Number(process.env.REPLAY_DELAY_MS ?? 120_000));

// Replays run at a bounded pace; the docs ask to poll "every few minutes at most".
const REPLAY_POLL_MS = Math.max(60_000, Number(process.env.REPLAY_POLL_MS ?? 300_000));

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function backoff(attempts: number): number {
  return RESUME_BACKOFF_MS[Math.min(attempts, RESUME_BACKOFF_MS.length - 1)];
}

function isActive(status: string | null | undefined): boolean {
  const value = (status ?? '').toLowerCase();
  return value === 'active' || value === 'enabled';
}

// Next UTC midnight, plus a minute of margin: when the daily replay slot frees up.
function nextUtcDay(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 1));
}

async function current(): Promise<Subscription | null> {
  return db.subscription.findUnique({ where: { id: 1 } });
}

// ---- state transitions ------------------------------------------------------
// Shared by the notification webhook, the supervisor's polling and the UI so a
// transition is recorded the same way whoever noticed it first.

export async function markSuspended(
  by: 'system' | 'user',
  reason: string | null,
  noticedBy: ActivitySource,
): Promise<void> {
  const record = await current();
  if (!record) return;
  const alreadyKnown = !!record.suspendedAt;

  // Re-suspended shortly after a resume: keep climbing the backoff instead of
  // starting over, or a broken endpoint gets resumed every minute.
  const recentlyResumed = record.lastResumedAt && Date.now() - record.lastResumedAt.getTime() < STABLE_AFTER_MS;
  const attempts = alreadyKnown || recentlyResumed ? record.resumeAttempts : 0;

  await db.subscription.update({
    where: { id: 1 },
    data: {
      status: 'suspended',
      suspendedAt: record.suspendedAt ?? new Date(),
      suspensionSource: by,
      suspensionReason: reason ?? record.suspensionReason,
      resumeAttempts: attempts,
      // A user suspension is a decision, not an incident: never undone automatically.
      nextResumeAt: by === 'system' ? (record.nextResumeAt ?? new Date(Date.now() + backoff(attempts))) : null,
      lastCheckedAt: new Date(),
    },
  });

  if (alreadyKnown && record.suspensionSource === by) return;

  const plan = by === 'user'
    ? 'suspended by a user — it will not be resumed automatically'
    : AUTO_RECOVERY_ENABLED
      ? `suspended by the platform — automatic resume planned in ${Math.round(backoff(attempts) / 1000)}s once the app is healthy`
      : 'suspended by the platform — automatic recovery is disabled (AUTO_RECOVERY_ENABLED=false)';
  await recordActivity('notification', noticedBy, 'warn', `Subscription ${plan}${reason ? ` (reason: ${reason})` : ''}`);
}

export async function markRevoked(reason: string | null, noticedBy: ActivitySource): Promise<void> {
  const record = await current();
  if (!record) return;
  await db.subscription.update({
    where: { id: 1 },
    data: { status: 'revoked', nextResumeAt: null, replayPending: false, nextReplayAt: null, lastCheckedAt: new Date() },
  });
  if (record.status === 'revoked') return;
  await recordActivity('notification', noticedBy, 'error',
    `Subscription revoked — the app or connection was removed from the PIM; it cannot be resumed, create a new subscription${reason ? ` (reason: ${reason})` : ''}`);
}

// The subscription is active again. If it had been suspended, the events
// captured meanwhile are scheduled for replay.
export async function markResumed(noticedBy: ActivitySource): Promise<void> {
  const record = await current();
  if (!record) return;
  const wasSuspended = !!record.suspendedAt;

  await db.subscription.update({
    where: { id: 1 },
    data: {
      status: 'active',
      suspendedAt: null,
      suspensionSource: null,
      suspensionReason: null,
      nextResumeAt: null,
      lastResumedAt: wasSuspended ? new Date() : record.lastResumedAt,
      replayPending: wasSuspended ? true : record.replayPending,
      nextReplayAt: wasSuspended ? new Date(Date.now() + REPLAY_DELAY_MS) : record.nextReplayAt,
      lastCheckedAt: new Date(),
    },
  });

  if (!wasSuspended) return;
  const downFor = Math.round((Date.now() - record.suspendedAt!.getTime()) / 60_000);
  const replay = AUTO_REPLAY_ENABLED
    ? `replay of the captured events planned in ${Math.round(REPLAY_DELAY_MS / 1000)}s`
    : 'captured events are waiting — automatic replay is disabled, use "Replay now"';
  await recordActivity('notification', noticedBy, 'info', `Subscription active again after ${downFor} min — ${replay}`);
}

// ---- notifications ----------------------------------------------------------

export interface StatusNotification {
  notification_type: string;
  timestamp?: string;
  subscription_id?: string;
  subscriber_id?: string;
  destination?: string;
  events?: string[];
  reason?: string;
  subject?: string;
}

export async function handleNotification(notification: StatusNotification): Promise<void> {
  const record = await current();
  const type = notification.notification_type;
  const reason = notification.reason ?? null;

  if (!record?.subscriptionId || notification.subscription_id !== record.subscriptionId) {
    await recordActivity('notification', 'platform', 'warn',
      `Notification ${type} for subscription ${notification.subscription_id ?? '?'}, which is not the current one — ignored`,
      notification);
    return;
  }

  await recordActivity('notification', 'platform', type === 'subscription.resumed' ? 'info' : 'warn',
    `Received ${type}${reason ? ` — ${reason}` : ''}`, notification);

  switch (type) {
    case 'subscription.suspended.system':
      return markSuspended('system', reason, 'platform');
    case 'subscription.suspended.user':
      return markSuspended('user', reason, 'platform');
    case 'subscription.revoked':
      return markRevoked(reason, 'platform');
    case 'subscription.resumed':
      return markResumed('platform');
    default:
      log.warn(`unknown notification type "${type}"`);
  }
}

// ---- health -----------------------------------------------------------------

export interface HealthCheck {
  name: string;
  ok: boolean;
  detail: string;
}

// What has to hold before events are let in again: the platform must be able to
// reach us, the queue must have room and a worker to drain it, and the PIM must
// accept our credentials (or every event would fail in the worker).
export async function checkHealth(): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];

  const base = publicBaseUrl();
  if (!base) {
    checks.push({ name: 'public endpoint', ok: false, detail: 'APP_PUBLIC_URL is not set' });
  } else {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5_000), redirect: 'manual' });
      checks.push({
        name: 'public endpoint',
        ok: res.status === 200,
        detail: `${base}/health answered HTTP ${res.status}`,
      });
    } catch (err) {
      checks.push({ name: 'public endpoint', ok: false, detail: `${base}/health unreachable — ${message(err)}` });
    }
  }

  try {
    const depth = await getQueueDepth();
    const backlog = depth.ready + depth.retryPending;
    checks.push({
      name: 'queue',
      ok: depth.consumers > 0 && backlog <= RECOVERY_MAX_BACKLOG,
      detail: `${depth.consumers} consumer(s), ${depth.ready} ready, ${depth.retryPending} in retry (max ${RECOVERY_MAX_BACKLOG})`,
    });
  } catch (err) {
    checks.push({ name: 'queue', ok: false, detail: `RabbitMQ unreachable — ${message(err)}` });
  }

  try {
    await akeneoTokenProvider.getToken();
    checks.push({ name: 'PIM credentials', ok: true, detail: 'token available' });
  } catch (err) {
    checks.push({ name: 'PIM credentials', ok: false, detail: message(err) });
  }

  return checks;
}

function formatChecks(checks: HealthCheck[]): string {
  return checks.map(check => `${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`).join(' · ');
}

// ---- supervisor steps -------------------------------------------------------

// Polling fallback: aligns the local state with the platform. A suspension
// notification is sent once, retried for a few seconds, and is therefore easily
// missed precisely when the app was down — which is when suspensions happen.
async function syncStatus(): Promise<Subscription | null> {
  const before = await current();
  if (!before?.subscriptionId) return before;

  let after: Subscription | null;
  try {
    after = await eventPlatform.refreshStatus();
  } catch (err) {
    log.warn(`status refresh failed: ${message(err)}`);
    return before;
  }
  if (!after) return before;

  const status = (after.status ?? '').toLowerCase();
  if (status === 'suspended' && !before.suspendedAt) {
    await markSuspended(await guessSuspensionSource(), null, 'system');
  } else if (status === 'revoked' && before.status !== 'revoked') {
    await markRevoked(null, 'system');
  } else if (isActive(status) && before.suspendedAt) {
    await markResumed('system');
  } else if (status === 'deleted' && (before.status ?? '').toLowerCase() !== 'deleted') {
    await handleDeleted();
  }

  // Stable for long enough: the next suspension starts the backoff over.
  const refreshed = await current();
  if (refreshed && isActive(refreshed.status) && refreshed.resumeAttempts > 0
      && refreshed.lastResumedAt && Date.now() - refreshed.lastResumedAt.getTime() > STABLE_AFTER_MS) {
    await db.subscription.update({ where: { id: 1 }, data: { resumeAttempts: 0 } });
  }
  return current();
}

// Without the notification there is no telling who suspended the subscription,
// except from the platform's own action log. Best effort: anything not clearly
// a user action is treated as a system suspension (and resumed).
async function guessSuspensionSource(): Promise<'system' | 'user'> {
  try {
    const logs = await eventPlatform.listPlatformLogs({ logType: 'action', limit: 10 });
    const last = logs.find(entry => (entry.operation ?? '').includes('suspend'));
    return last && (last.operation ?? '').includes('user') ? 'user' : 'system';
  } catch {
    return 'system';
  }
}

async function handleDeleted(): Promise<void> {
  if (!AUTO_RECREATE) {
    await recordActivity('subscription', 'system', 'error',
      'The subscription no longer exists on the platform — recreate it (or set AUTO_RECREATE=true)');
    return;
  }
  try {
    const created = await eventPlatform.recreateSubscription();
    await recordActivity('subscription', 'system', 'warn',
      `The subscription no longer existed on the platform — recreated as ${created.subscriptionId}`);
  } catch (err) {
    await recordActivity('subscription', 'system', 'error', `Automatic recreation failed: ${message(err)}`);
  }
}

// Resumes a system-suspended subscription once its time has come and the app is
// healthy; otherwise pushes the next attempt further away.
async function maybeResume(record: Subscription): Promise<void> {
  if (!AUTO_RECOVERY_ENABLED) return;
  if ((record.status ?? '').toLowerCase() !== 'suspended' || record.suspensionSource !== 'system') return;
  if (record.nextResumeAt && record.nextResumeAt.getTime() > Date.now()) return;

  const attempt = record.resumeAttempts + 1;
  const checks = await checkHealth();
  const healthy = checks.every(check => check.ok);

  if (!healthy) {
    const delay = backoff(attempt);
    await db.subscription.update({
      where: { id: 1 },
      data: { resumeAttempts: attempt, nextResumeAt: new Date(Date.now() + delay) },
    });
    await recordActivity('health_check', 'system', 'warn',
      `Not resuming yet (attempt ${attempt}) — ${formatChecks(checks)}. Next check in ${Math.round(delay / 1000)}s`, checks);
    return;
  }

  await recordActivity('health_check', 'system', 'info', `App healthy — ${formatChecks(checks)}`, checks);

  try {
    const after = await eventPlatform.enableSubscription();
    if (isActive(after.status)) {
      await db.subscription.update({ where: { id: 1 }, data: { resumeAttempts: attempt } });
      await recordActivity('resume', 'system', 'info', `Subscription resumed automatically (attempt ${attempt})`);
      await markResumed('system');
      return;
    }
    const delay = backoff(attempt);
    await db.subscription.update({
      where: { id: 1 },
      data: { status: after.status, resumeAttempts: attempt, nextResumeAt: new Date(Date.now() + delay) },
    });
    await recordActivity('resume', 'system', 'warn',
      `Resume requested but the platform reports "${after.status}" — retrying in ${Math.round(delay / 1000)}s`);
  } catch (err) {
    const delay = backoff(attempt);
    await db.subscription.update({
      where: { id: 1 },
      data: { resumeAttempts: attempt, nextResumeAt: new Date(Date.now() + delay) },
    });
    await recordActivity('resume', 'system', 'error',
      `Resume failed (attempt ${attempt}): ${message(err)} — retrying in ${Math.round(delay / 1000)}s`);
  }
}

async function activeReplay(): Promise<boolean> {
  const running = await db.subscriptionReplay.findFirst({
    where: { status: { notIn: eventPlatform.FINAL_REPLAY_STATUSES } },
  });
  return !!running;
}

// Dry-run then request a replay. Used by the supervisor once the subscription is
// active again, and by the "Replay now" button. Returns what happened, in words.
export async function startReplay(source: 'system' | 'user'): Promise<string> {
  const record = await current();
  if (!record?.subscriptionId) throw new Error('No subscription yet.');

  const dryRun = await eventPlatform.replayDryRun();
  const window = dryRun.oldest_available_at
    ? ` (${dryRun.oldest_available_at} → ${dryRun.newest_available_at ?? '?'})` : '';

  if (dryRun.replayable_event_count === 0) {
    await db.subscription.update({ where: { id: 1 }, data: { replayPending: false, nextReplayAt: null } });
    const text = 'Nothing to replay — no event was captured during the suspension';
    await recordActivity('replay', source, 'info', text, dryRun);
    return text;
  }

  if (!dryRun.replay_available) {
    const retryAt = dryRun.blocking_reason === 'daily_quota_consumed'
      ? nextUtcDay()
      : new Date(Date.now() + REPLAY_POLL_MS);
    await db.subscription.update({ where: { id: 1 }, data: { replayPending: true, nextReplayAt: retryAt } });
    const text = `${dryRun.replayable_event_count} event(s) waiting${window} but replay is not available yet (${dryRun.blocking_reason ?? 'unknown reason'}) — next try ${retryAt.toISOString()}`;
    await recordActivity('replay', source, 'warn', text, dryRun);
    return text;
  }

  const { replay, conflict } = await eventPlatform.requestReplay();
  if (conflict || !replay) {
    const retryAt = /quota/i.test(conflict ?? '') ? nextUtcDay() : new Date(Date.now() + REPLAY_POLL_MS);
    await db.subscription.update({ where: { id: 1 }, data: { replayPending: true, nextReplayAt: retryAt } });
    const text = `Replay refused by the platform: ${conflict ?? 'no replay returned'} — next try ${retryAt.toISOString()}`;
    await recordActivity('replay', source, 'warn', text);
    return text;
  }

  await db.subscription.update({ where: { id: 1 }, data: { replayPending: false, nextReplayAt: null } });

  if (replay.status === 'empty') {
    const text = 'Nothing to replay (the platform answered "empty")';
    await recordActivity('replay', source, 'info', text, replay);
    return text;
  }

  await db.subscriptionReplay.create({
    data: {
      replayId: replay.replay_id,
      subscriptionId: record.subscriptionId,
      status: replay.status,
      source,
      expectedCount: dryRun.replayable_event_count,
      requestedAt: replay.requested_at ? new Date(replay.requested_at) : new Date(),
      selectionCutoff: replay.selection_cutoff ? new Date(replay.selection_cutoff) : null,
      lastCheckedAt: new Date(),
    },
  });
  const text = `Replay ${replay.replay_id} requested — ${dryRun.replayable_event_count} captured event(s)${window}`;
  await recordActivity('replay', source, 'info', text, { dryRun, replay });
  return text;
}

async function maybeReplay(record: Subscription): Promise<void> {
  if (!AUTO_REPLAY_ENABLED || !record.replayPending || !isActive(record.status)) return;
  if (record.nextReplayAt && record.nextReplayAt.getTime() > Date.now()) return;
  if (await activeReplay()) return;

  try {
    await startReplay('system');
  } catch (err) {
    await db.subscription.update({
      where: { id: 1 },
      data: { nextReplayAt: new Date(Date.now() + REPLAY_POLL_MS) },
    });
    await recordActivity('replay', 'system', 'error', `Replay request failed: ${message(err)}`);
  }
}

// Follows every unfinished replay until its final status, at the pace the docs
// ask for. `force` refreshes right away (the UI's refresh button).
export async function trackReplays(force = false): Promise<void> {
  const open = await db.subscriptionReplay.findMany({
    where: { status: { notIn: eventPlatform.FINAL_REPLAY_STATUSES } },
  });

  for (const row of open) {
    if (!force && row.lastCheckedAt && Date.now() - row.lastCheckedAt.getTime() < REPLAY_POLL_MS) continue;

    let replay: eventPlatform.ReplayStatus | null;
    try {
      replay = await eventPlatform.getReplay(row.replayId);
    } catch (err) {
      log.warn(`replay ${row.replayId} status check failed: ${message(err)}`);
      continue;
    }

    if (!replay) {
      // 404 once the subscription is deleted or revoked.
      await db.subscriptionReplay.update({
        where: { id: row.id },
        data: { status: 'failed', terminalReason: 'replay no longer known by the platform', lastCheckedAt: new Date() },
      });
      await recordActivity('replay', 'system', 'warn', `Replay ${row.replayId} no longer exists on the platform`);
      continue;
    }

    await db.subscriptionReplay.update({
      where: { id: row.id },
      data: {
        status: replay.status,
        lastProgressAt: replay.last_progress_at ? new Date(replay.last_progress_at) : row.lastProgressAt,
        completedAt: replay.completed_at ? new Date(replay.completed_at) : row.completedAt,
        claimedCount: replay.claimed_count ?? row.claimedCount,
        deliveredCount: replay.delivered_count ?? row.deliveredCount,
        retryCount: replay.retry_count ?? row.retryCount,
        expiredCount: replay.expired_count ?? row.expiredCount,
        terminalReason: replay.terminal_reason ?? row.terminalReason,
        lastCheckedAt: new Date(),
      },
    });

    const progress = `${replay.delivered_count ?? 0}/${row.expectedCount ?? '?'} delivered, ${replay.retry_count ?? 0} retried, ${replay.expired_count ?? 0} expired`;

    if (replay.status === row.status) {
      log.info(`replay ${row.replayId} ${replay.status} — ${progress}`);
      continue;
    }

    switch (replay.status) {
      case 'completed':
        await recordActivity('replay', 'system', 'info', `Replay ${row.replayId} completed — ${progress}`, replay);
        break;
      case 'partial':
      case 'failed':
        // The daily slot is freed by a non-completed replay: what is left (if
        // anything) is tried again later; the dry-run says when nothing is.
        await db.subscription.update({
          where: { id: 1 },
          data: { replayPending: true, nextReplayAt: new Date(Date.now() + 3_600_000) },
        });
        await recordActivity('replay', 'system', 'warn',
          `Replay ${row.replayId} ended ${replay.status}${replay.terminal_reason ? ` (${replay.terminal_reason})` : ''} — ${progress}; remaining events will be retried in 1h`, replay);
        break;
      case 'aborted':
        // Suspended during the replay: the next resume schedules a new one.
        await db.subscription.update({ where: { id: 1 }, data: { replayPending: true } });
        await recordActivity('replay', 'system', 'warn',
          `Replay ${row.replayId} aborted — the subscription was suspended during it; a new replay will follow the next resume`, replay);
        break;
      default:
        await recordActivity('replay', 'system', 'info', `Replay ${row.replayId} ${replay.status} — ${progress}`);
    }
  }
}

// One supervisor pass. Each step is independent: a failing status refresh must
// not prevent tracking a running replay.
export async function supervise(): Promise<void> {
  const record = await syncStatus();
  if (!record?.subscriptionId) return;

  await maybeResume(record).catch(err => log.error(`resume step failed: ${message(err)}`));
  const afterResume = await current();
  if (afterResume) await maybeReplay(afterResume).catch(err => log.error(`replay step failed: ${message(err)}`));
  await trackReplays().catch(err => log.error(`replay tracking failed: ${message(err)}`));
}
