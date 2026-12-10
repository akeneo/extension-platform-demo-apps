import { db } from '../lib/db';

const RETENTION_DAYS = 14;

async function run(): Promise<void> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);

  const { count } = await db.syncAttempt.deleteMany({ where: { queuedAt: { lt: cutoff } } });
  const events = await db.eventLog.deleteMany({ where: { receivedAt: { lt: cutoff } } });
  const activity = await db.subscriptionActivity.deleteMany({ where: { createdAt: { lt: cutoff } } });

  console.log(`Deleted ${count} sync attempt log(s), ${events.count} received event(s) and ${activity.count} subscription activity line(s) older than ${RETENTION_DAYS} days.`);
  process.exit(0);
}

run().catch(e => { console.error(e); process.exit(1); });
