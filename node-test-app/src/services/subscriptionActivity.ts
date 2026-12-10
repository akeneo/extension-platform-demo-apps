import { Prisma } from '@prisma/client';
import { db } from '../lib/db';

export type ActivityType =
  | 'notification'          // status change pushed by the platform
  | 'health_check'          // supervisor checks before resuming
  | 'resume'                // resume attempts and their outcome
  | 'replay'                // replay dry-runs, requests and progress
  | 'subscription'          // create / recreate / delete / suspend
  | 'notifications_config'; // subscriber notification channels

// platform: pushed to us by the Event Platform; system: decided by the
// supervisor; user: a button in the UI.
export type ActivitySource = 'platform' | 'system' | 'user';
export type ActivityLevel = 'info' | 'warn' | 'error';

// Writes one line to the subscription journal (Subscription › Logs) and mirrors
// it to the process output. Never throws: losing a journal line must not break
// the recovery it describes.
export async function recordActivity(
  type: ActivityType,
  source: ActivitySource,
  level: ActivityLevel,
  message: string,
  details?: unknown,
): Promise<void> {
  const line = `[subscription] ${type} (${source}) — ${message}`;
  if (level === 'error') console.error(line); else if (level === 'warn') console.warn(line); else console.log(line);

  await db.subscriptionActivity.create({
    data: {
      type, source, level, message,
      details: details === undefined ? undefined : (details as Prisma.InputJsonValue),
    },
  }).catch(err => console.error(`[subscription] could not record activity: ${err instanceof Error ? err.message : String(err)}`));
}
