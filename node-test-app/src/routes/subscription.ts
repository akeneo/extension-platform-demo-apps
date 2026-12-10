import { Router } from 'express';
import { db } from '../lib/db';
import * as eventPlatform from '../services/eventPlatformClient';
import * as recovery from '../services/subscriptionRecovery';
import { publicBaseUrl } from '../lib/publicUrl';
import { recordActivity, type ActivityType } from '../services/subscriptionActivity';

const router = Router();
const log = {
  info: (message: string) => console.log(`[subscription] ${message}`),
  error: (message: string) => console.error(`[subscription] ${message}`),
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Subscription page: current state, recovery status, replays, recent activity.
router.get('/subscription', async (req, res) => {
  let record = await db.subscription.findUnique({ where: { id: 1 } });

  // Best-effort live status refresh; don't fail the page if the API is down.
  let refreshError: string | null = null;
  if (record?.subscriberId) {
    try {
      record = await eventPlatform.refreshStatus();
    } catch (err) {
      refreshError = errorMessage(err);
    }
  }

  const destinationUrl = eventPlatform.destinationUrl();
  const status = (record?.status ?? '').toLowerCase();
  const isEnabled = status === 'active' || status === 'enabled';

  const [replays, activity] = await Promise.all([
    db.subscriptionReplay.findMany({ orderBy: { createdAt: 'desc' }, take: 5 }),
    db.subscriptionActivity.findMany({ orderBy: { createdAt: 'desc' }, take: 10 }),
  ]);

  res.render('subscription/index.njk', {
    subscription: record,
    events: eventPlatform.SUBSCRIBED_EVENTS,
    destinationUrl,
    notificationUrl: eventPlatform.notificationUrl(),
    isEnabled,
    isSuspended: status === 'suspended',
    isRevoked: status === 'revoked',
    refreshError,
    replays,
    replayRunning: replays.some(replay => !eventPlatform.FINAL_REPLAY_STATUSES.includes(replay.status)),
    activity,
    autoRecovery: recovery.AUTO_RECOVERY_ENABLED,
    autoReplay: recovery.AUTO_REPLAY_ENABLED,
    flash: typeof req.query.flash === 'string' ? req.query.flash : null,
    publicUrlSet: !!publicBaseUrl(),
  });
});

// Runs a UI action, journals it as a user action, and redirects back with a
// short message — or renders the error page.
function action(
  name: string,
  type: ActivityType,
  run: () => Promise<string | { text: string; level: 'info' | 'warn' }>,
) {
  return async (_req: any, res: any) => {
    log.info(`${name} requested`);
    try {
      const result = await run();
      const outcome = typeof result === 'string' ? result : result.text;
      await recordActivity(type, 'user', typeof result === 'string' ? 'info' : result.level, outcome);
      res.redirect(`/subscription?flash=${encodeURIComponent(outcome)}`);
    } catch (err) {
      const message = errorMessage(err);
      log.error(`${name} failed: ${message}`);
      await recordActivity(type, 'user', 'error', `${name} failed: ${message}`);
      res.status(502).render('subscription/error.njk', { action: name, message });
    }
  };
}

router.post('/subscription/create', action('create', 'subscription', async () => {
  const created = await eventPlatform.createSubscription();
  return `Subscription ${created.subscriptionId} created`;
}));

// Delete the current subscription and create a fresh one. Use this when the
// subscribed event list has drifted from the code (the platform offers no
// edit-events endpoint, so re-enabling can't add a missing event).
router.post('/subscription/recreate', action('recreate', 'subscription', async () => {
  const created = await eventPlatform.recreateSubscription();
  return `Subscription recreated as ${created.subscriptionId}`;
}));

router.post('/subscription/enable', action('resume', 'resume', async () => {
  const after = await eventPlatform.enableSubscription();
  const status = (after.status ?? '').toLowerCase();
  if (status === 'active' || status === 'enabled') {
    await recovery.markResumed('user');
    return 'Subscription resumed manually';
  }
  return `Resume requested — the platform reports "${after.status}"`;
}));

// Suspends on purpose: the platform captures the events meanwhile, which is the
// way to demo resume + replay. A user suspension is never resumed automatically.
router.post('/subscription/suspend', action('suspend', 'subscription', async () => {
  await eventPlatform.suspendSubscription();
  await recovery.markSuspended('user', 'suspended from the app', 'user');
  return 'Subscription suspended manually — events are captured by the platform until it is resumed';
}));

router.post('/subscription/replay', action('replay', 'replay', () => recovery.startReplay('user')));

router.post('/subscription/replay/refresh', action('replay refresh', 'replay', async () => {
  await recovery.trackReplays(true);
  return 'Replay status refreshed';
}));

router.post('/subscription/dry-run', action('dry-run', 'replay', async () => {
  const dryRun = await eventPlatform.replayDryRun();
  const window = dryRun.oldest_available_at ? ` (${dryRun.oldest_available_at} → ${dryRun.newest_available_at ?? '?'})` : '';
  return `${dryRun.replayable_event_count} captured event(s) waiting${window} — replay ${dryRun.replay_available ? 'available' : `not available (${dryRun.blocking_reason ?? '?'})`}`;
}));

router.post('/subscription/health', action('health check', 'health_check', async () => {
  const checks = await recovery.checkHealth();
  return {
    text: checks.map(check => `${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`).join(' · '),
    level: checks.every(check => check.ok) ? 'info' : 'warn',
  };
}));

router.post('/subscription/notifications', action('configure notifications', 'notifications_config', async () => {
  const result = await eventPlatform.configureNotifications(true);
  return result.url
    ? `Status notifications sent to ${result.url} (and by email)`
    : 'Notification webhook needs an https APP_PUBLIC_URL — email only';
}));

// ---- Subscription › Logs ------------------------------------------------------
// Two sources side by side: what this app did (the journal), and what the Event
// Platform recorded (deliveries, errors, actions — GET /logs, 30 days).

router.get('/subscription/logs', async (req, res) => {
  const tab = req.query.tab === 'platform' ? 'platform' : 'app';
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const pageSize = 25;

  const logType = req.query.log_type === 'action' || req.query.log_type === 'error' ? req.query.log_type : undefined;
  const errorReason = typeof req.query.error_reason === 'string' && req.query.error_reason ? req.query.error_reason : undefined;
  const activityType = typeof req.query.type === 'string' && req.query.type ? req.query.type : undefined;

  let activity: Awaited<ReturnType<typeof db.subscriptionActivity.findMany>> = [];
  let platformLogs: eventPlatform.PlatformLog[] = [];
  let platformError: string | null = null;

  if (tab === 'app') {
    activity = await db.subscriptionActivity.findMany({
      where: activityType ? { type: activityType } : undefined,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * pageSize,
      take: pageSize + 1,
    });
  } else {
    try {
      platformLogs = await eventPlatform.listPlatformLogs({
        page, limit: pageSize, logType, errorReason,
        allSubscriptions: req.query.scope === 'subscriber',
      });
    } catch (err) {
      platformError = errorMessage(err);
    }
  }

  // The platform paginates by page number: a full page means there may be more.
  const hasNext = tab === 'app' ? activity.length > pageSize : platformLogs.length === pageSize;

  res.render('subscription/logs.njk', {
    tab,
    page,
    hasNext,
    activity: activity.slice(0, pageSize),
    platformLogs: platformLogs.slice(0, pageSize),
    platformError,
    filters: {
      log_type: logType ?? '',
      error_reason: errorReason ?? '',
      type: activityType ?? '',
      scope: req.query.scope === 'subscriber' ? 'subscriber' : '',
    },
  });
});

export default router;
