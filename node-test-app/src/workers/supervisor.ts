import { configureNotifications } from '../services/eventPlatformClient';
import { AUTO_RECOVERY_ENABLED, AUTO_REPLAY_ENABLED, supervise } from '../services/subscriptionRecovery';
import { recordActivity } from '../services/subscriptionActivity';
import { db } from '../lib/db';

const INTERVAL_MS = Math.max(15_000, Number(process.env.SUPERVISOR_INTERVAL_MS ?? 60_000));

// Arbitrary key for the Postgres advisory lock held during a supervisor pass.
const SUPERVISOR_LOCK_KEY = 4_242_001;

// A pass can wait on health checks and Event Platform calls; the transaction
// holding the lock must outlive the slowest one.
const PASS_TIMEOUT_MS = 10 * 60_000;

// Runs inside the worker process, which may have several instances. Each pass
// takes a transaction-scoped advisory lock first: only one supervisor acts at a
// time, the others skip that pass. Without it two instances request the same
// replay or resume at once, and the loser leaves stale state behind.
export function startSupervisor(): void {
  let running = false;

  const tick = async () => {
    if (running) return; // a slow pass never overlaps the next one
    running = true;
    try {
      await db.$transaction(async tx => {
        const [{ locked }] = await tx.$queryRaw<Array<{ locked: boolean }>>`
          SELECT pg_try_advisory_xact_lock(${SUPERVISOR_LOCK_KEY}) AS locked`;
        if (!locked) return;
        await supervise();
      }, { maxWait: 10_000, timeout: PASS_TIMEOUT_MS });
    } catch (err) {
      console.error(`[supervisor] pass failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };

  // Subscribers created before notifications were set up — or after
  // APP_PUBLIC_URL changed — are pointed at the notification webhook at start.
  configureNotifications()
    .then(result => result.changed
      ? recordActivity('notifications_config', 'system', 'info', `Status notifications now sent to ${result.url} (and by email)`)
      : undefined)
    .catch(err => recordActivity('notifications_config', 'system', 'error',
      `Could not configure the notification webhook: ${err instanceof Error ? err.message : String(err)}`));

  console.log(`[supervisor] subscription supervisor every ${INTERVAL_MS / 1000}s — auto-resume ${AUTO_RECOVERY_ENABLED ? 'on' : 'off'}, auto-replay ${AUTO_REPLAY_ENABLED ? 'on' : 'off'}`);
  setTimeout(tick, 5_000);
  setInterval(tick, INTERVAL_MS).unref();
}
