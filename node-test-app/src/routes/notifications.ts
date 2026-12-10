import { Router, Request } from 'express';
import { db } from '../lib/db';
import { hmacValid } from '../lib/hmac';
import { getQueueDepth } from '../lib/queue';
import { handleNotification, type StatusNotification } from '../services/subscriptionRecovery';

const router = Router();
const log = {
  warn: (message: string) => console.warn(`[notifications] ${message}`),
  error: (message: string) => console.error(`[notifications] ${message}`),
};

// Status-change notifications from the Event Platform (subscription suspended,
// revoked or resumed). Signed with the subscriber's notification secret — a
// single secret, unlike event deliveries. The platform waits 5s for a 2xx and
// retries a 5xx or 429 a couple of times, then falls back to email.
router.post('/webhook/notifications', async (req: Request, res) => {
  const record = await db.subscription.findUnique({ where: { id: 1 } });
  const secret = record?.notificationSecret;
  const signature = (req.headers['x-akeneo-signature-primary'] as string) ?? '';

  if (!secret || !hmacValid(req.rawBody ?? '', signature, [secret])) {
    log.warn(`rejected notification — invalid signature${secret ? '' : ' (no notification secret configured)'}`);
    res.status(401).json({ error: 'Invalid signature' });
    return;
  }

  const notification = req.body as StatusNotification;
  if (!notification || typeof notification.notification_type !== 'string') {
    res.status(400).json({ error: 'Invalid payload' });
    return;
  }

  try {
    // Only bookkeeping happens here (a few DB writes); the resume and the
    // replay are the supervisor's job, out of the request.
    await handleNotification(notification);
    res.json({ ok: true });
  } catch (err) {
    log.error(`notification handling failed: ${err instanceof Error ? err.message : String(err)}`);
    res.status(500).json({ error: 'Notification could not be recorded' });
  }
});

// Liveness of what an event delivery needs (public, so it says ok/unavailable
// and nothing more): the database and the broker. The
// supervisor calls it through APP_PUBLIC_URL before resuming a subscription, so
// a success also proves the public route reaches this app.
router.get('/health', async (_req, res) => {
  const checks: Record<string, string> = {};
  let ok = true;

  try {
    await db.$queryRaw`SELECT 1`;
    checks.database = 'ok';
  } catch (err) {
    ok = false;
    checks.database = 'unavailable';
    log.warn(`health: database check failed — ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    await getQueueDepth();
    checks.queue = 'ok';
  } catch (err) {
    ok = false;
    checks.queue = 'unavailable';
    log.warn(`health: queue check failed — ${err instanceof Error ? err.message : String(err)}`);
  }

  res.status(ok ? 200 : 503).json({ ok, checks });
});

export default router;
