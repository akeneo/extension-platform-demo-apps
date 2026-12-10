import { Router } from 'express';
import { db } from '../lib/db';
import { getQueueDepth } from '../lib/queue';

const router = Router();

// Events received from the Event Platform, with the outcome of the sync each
// one triggered (its sync_attempt).
router.get('/events', (_req, res) => {
  res.render('events/index.njk');
});

router.get('/api/events', async (req, res) => {
  const limit = Math.min(200, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
  const offset = Math.max(0, parseInt(String(req.query.offset ?? '0'), 10) || 0);
  const status = typeof req.query.status === 'string' && req.query.status ? req.query.status : undefined;
  const replayed = req.query.replayed === 'true' ? true : undefined;
  const where = { ...(replayed ? { replayed } : {}) };

  try {
    // Processing status lives on the sync attempt; "queued" events are split
    // into running / completed / failed from it.
    const rows = await db.eventLog.findMany({ where, orderBy: { receivedAt: 'desc' }, take: 1000 });
    const attempts = await db.syncAttempt.findMany({
      where: { id: { in: rows.map(r => r.syncAttemptId).filter((id): id is number => id !== null) } },
    });
    const byId = new Map(attempts.map(a => [a.id, a]));

    const entries = rows.map(row => {
      const attempt = row.syncAttemptId ? byId.get(row.syncAttemptId) : undefined;
      const outcome = row.status !== 'queued' ? row.status : (attempt?.status ?? 'queued');
      return {
        id: row.id,
        eventId: row.eventId,
        eventType: row.eventType,
        eventTime: row.eventTime?.getTime() ?? null,
        subject: row.subject,
        status: outcome,
        reason: row.reason ?? attempt?.error ?? null,
        synced: attempt?.count ?? null,
        attempts: attempt?.attempts ?? null,
        syncAttemptId: row.syncAttemptId,
        replayed: row.replayed,
        replayedAt: row.replayedAt?.getTime() ?? null,
        receivedAt: row.receivedAt.getTime(),
        duration: attempt?.finishedAt ? attempt.finishedAt.getTime() - row.receivedAt.getTime() : null,
        payload: row.payload,
      };
    });

    const filtered = status ? entries.filter(e => e.status === status) : entries;
    const counts: Record<string, number> = {};
    for (const e of entries) counts[e.status] = (counts[e.status] ?? 0) + 1;

    res.json({ entries: filtered.slice(offset, offset + limit), total: filtered.length, counts, limit, offset });
  } catch (err) {
    console.error('Events API error:', err);
    res.json({ entries: [], total: 0, counts: {}, limit, offset });
  }
});

router.get('/api/queue', async (_req, res) => {
  try {
    res.json(await getQueueDepth());
  } catch (err) {
    res.status(503).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
