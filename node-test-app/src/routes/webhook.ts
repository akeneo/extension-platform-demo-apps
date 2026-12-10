import { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { db } from '../lib/db';
import { hmacValid } from '../lib/hmac';
import { getQueueDepth, publish, SyncJobData } from '../lib/queue';

const router = Router();

// Backpressure. Above this many messages waiting in the queue the webhook
// answers 429: the Event Platform then slows its delivery rate down instead of
// counting failures — a 5xx or a timeout lowers the success rate and, below 90%
// over an hour, gets the subscription suspended. 0 disables.
const BACKPRESSURE_BACKLOG = Math.max(0, Number(process.env.WEBHOOK_BACKPRESSURE_BACKLOG ?? 5000));
const BACKLOG_CACHE_MS = 5_000;
let backlogCache: { at: number; backlog: number } | null = null;

// Read at most every few seconds so a burst of deliveries does not turn into a
// burst of broker round trips. An unreachable broker reads as "no backlog":
// publishing then fails on its own and says why.
async function currentBacklog(): Promise<number> {
  if (backlogCache && Date.now() - backlogCache.at < BACKLOG_CACHE_MS) return backlogCache.backlog;
  try {
    const depth = await getQueueDepth();
    backlogCache = { at: Date.now(), backlog: depth.ready + depth.retryPending };
  } catch {
    backlogCache = { at: Date.now(), backlog: 0 };
  }
  return backlogCache.backlog;
}

// CloudEvent extension attributes are strings on some transports.
function isReplayed(event: any): boolean {
  return event?.replay === true || event?.replay === 'true';
}

// The secrets of the subscription created from the app, plus AKENEO_WEBHOOK_SECRET
// (comma-separated, for rotation or a subscription created by hand).
async function loadSecrets(): Promise<string[]> {
  const record = await db.subscription.findUnique({ where: { id: 1 } });
  const fromDb = [record?.secretPrimary, record?.secretSecondary].filter(Boolean) as string[];
  const fromEnv = (process.env.AKENEO_WEBHOOK_SECRET ?? '').split(',').map(s => s.trim()).filter(Boolean);
  return [...new Set([...fromDb, ...fromEnv])];
}

// What the worker should do for one event: re-sync the product, or the
// products of the product model, when they are already in the catalogue.
async function jobFor(event: any): Promise<{ subject: string | null; job: SyncJobData | null; reason: string | null }> {
  const type: string = event?.type ?? '';
  const data = event?.data ?? {};
  const isModel = type.includes('product-model') || type.includes('product_model') || (!data.product && !!data.product_model);

  if (isModel) {
    const code: string | null = data.product_model?.code ?? null;
    if (!code) return { subject: null, job: null, reason: 'no product model code in the event' };
    const known = await db.product.count({ where: { parent: code } });
    if (!known) return { subject: code, job: null, reason: 'product model not in the catalogue' };
    return { subject: code, job: { type: 'syncByModelCode', modelCodes: [code] }, reason: null };
  }

  const uuid: string | null = data.product?.uuid ?? null;
  if (!uuid) return { subject: null, job: null, reason: 'no product uuid in the event' };
  return { subject: uuid, job: { type: 'productUpdated', identifier: uuid, isUuid: true }, reason: null };
}

// Any unexpected failure answers 429 rather than 5xx: the platform redelivers
// it later without counting it against the subscription's success rate.
router.post('/webhook/product-updated', async (req: Request, res) => {
  try {
    await handleDelivery(req, res);
  } catch (err) {
    console.error(`[webhook] delivery failed — ${err instanceof Error ? err.message : String(err)}, answering 429 so it is redelivered`);
    if (!res.headersSent) {
      res.status(429).set('Retry-After', '30').json({ error: 'Temporarily unavailable, retry later' });
    }
  }
});

async function handleDelivery(req: Request, res: Response): Promise<void> {
  const secrets = await loadSecrets();
  const body = req.rawBody ?? '';
  const primary = (req.headers['x-akeneo-signature-primary'] as string) ?? '';
  const secondary = (req.headers['x-akeneo-signature-secondary'] as string) ?? '';

  const valid = (primary && hmacValid(body, primary, secrets)) ||
                (secondary && hmacValid(body, secondary, secrets));
  if (!valid) {
    console.warn(`[webhook] rejected delivery — invalid signature (${secrets.length} secret(s) tried)`);
    res.status(401).json({ error: 'Invalid signature' });
    return;
  }

  const parsed = req.body;
  if (!parsed || typeof parsed !== 'object') {
    res.status(400).json({ error: 'Invalid payload' });
    return;
  }

  // A single CloudEvent, an array of them, or an { events: [...] } envelope.
  const events: any[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed.events) ? parsed.events : [parsed];

  if (BACKPRESSURE_BACKLOG > 0) {
    const backlog = await currentBacklog();
    if (backlog > BACKPRESSURE_BACKLOG) {
      console.warn(`[webhook] throttling — ${backlog} message(s) waiting (limit ${BACKPRESSURE_BACKLOG}), answering 429`);
      res.status(429).set('Retry-After', '30').json({ error: 'Too many events waiting, slow down' });
      return;
    }
  }

  // Delivery is at-least-once, and a replay re-sends events with their original
  // id: an event already received is skipped, unless queuing it or syncing it
  // failed — re-sending it is then the point.
  const incomingIds = events.map(event => event?.id).filter((id): id is string => typeof id === 'string');
  const previous = incomingIds.length === 0 ? [] : await db.eventLog.findMany({
    where: { eventId: { in: incomingIds }, status: { not: 'failed' } },
    select: { eventId: true, syncAttemptId: true },
  });
  const failedAttempts = new Set((await db.syncAttempt.findMany({
    where: { id: { in: previous.map(row => row.syncAttemptId).filter((id): id is number => id !== null) }, status: 'failed' },
    select: { id: true },
  })).map(row => row.id));
  const alreadyHandled = new Set(previous
    .filter(row => row.syncAttemptId === null || !failedAttempts.has(row.syncAttemptId))
    .map(row => row.eventId));

  let queued = 0;
  let ignored = 0;
  let duplicates = 0;

  for (const event of events) {
    const eventId: string | null = typeof event?.id === 'string' ? event.id : null;
    if (eventId && alreadyHandled.has(eventId)) {
      duplicates++;
      continue;
    }
    if (eventId) alreadyHandled.add(eventId); // the same id twice in one delivery

    const replayed = isReplayed(event);
    const { subject, job, reason } = await jobFor(event);
    const row = await db.eventLog.create({
      data: {
        eventId,
        eventType: event?.type ?? null,
        eventTime: event?.time ? new Date(event.time) : null,
        subject,
        status: job ? 'queued' : 'ignored',
        reason,
        replayed,
        replayedAt: replayed && event?.replayedat ? new Date(event.replayedat) : null,
        payload: event as Prisma.InputJsonValue,
      },
    });

    if (!job) {
      ignored++;
      continue;
    }

    const attempt = await db.syncAttempt.create({ data: { type: 'webhook', input: subject } });
    try {
      await publish(attempt.id, job);
    } catch (err) {
      // Marked failed so the redelivery that follows the 429 is not skipped as
      // a duplicate.
      const message = err instanceof Error ? err.message : String(err);
      await db.eventLog.update({ where: { id: row.id }, data: { status: 'failed', reason: `could not queue: ${message}` } });
      await db.syncAttempt.update({ where: { id: attempt.id }, data: { status: 'failed', error: message, finishedAt: new Date() } });
      throw err;
    }
    await db.eventLog.update({ where: { id: row.id }, data: { syncAttemptId: attempt.id } });
    queued++;
  }

  console.log(`[webhook] ${events.length} event(s): ${queued} queued, ${ignored} ignored, ${duplicates} duplicate(s)`);
  res.json({ queued, ignored, duplicates });
}

export default router;
