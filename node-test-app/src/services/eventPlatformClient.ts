import * as crypto from 'crypto';
import type { Subscription } from '@prisma/client';
import { db } from '../lib/db';
import { akeneoTokenProvider } from './akeneoTokenProvider';
import { publicBaseUrl, requirePublicBaseUrl } from '../lib/publicUrl';

// Client for the Akeneo Event Platform API (a service separate from the PIM's
// own REST API). It authenticates with the PIM connection: the platform checks
// the X-PIM-* headers against the PIM itself.

const BASE_URL = (process.env.EVENT_PLATFORM_URL ?? 'https://event.prd.sdk.akeneo.cloud/api/v1').replace(/\/$/, '');
const PIM_URL = (process.env.AKENEO_BASE_URL ?? '').replace(/\/$/, '');
const CLIENT_ID = process.env.AKENEO_CLIENT_ID ?? '';
// Technical contact email for the subscriber. Must be a valid email — not the
// connection username, which the platform rejects here.
const TECHNICAL_EMAIL = process.env.EVENT_PLATFORM_TECHNICAL_EMAIL || 'demo@example.com';
const SUBSCRIBER_NAME = process.env.EVENT_PLATFORM_SUBSCRIBER_NAME || 'Node Test App';

// The event types the subscription carries (comma-separated in
// EVENT_PLATFORM_EVENTS). The webhook re-syncs the product (data.product.uuid)
// or the product model's products (data.product_model.code) of each event.
export const SUBSCRIBED_EVENTS = (process.env.EVENT_PLATFORM_EVENTS ?? 'com.akeneo.pim.v1.product.updated')
  .split(',').map(s => s.trim()).filter(Boolean);

function log(message: string): void {
  console.log(`[event-platform] ${message}`);
}

interface ApiResponse {
  status: number;
  data: any;
  headers: Headers;
}

async function send(
  method: string,
  path: string,
  options: { body?: unknown; params?: Record<string, string | number> },
): Promise<ApiResponse> {
  const token = await akeneoTokenProvider.getToken();
  const query = options.params
    ? '?' + new URLSearchParams(Object.entries(options.params).map(([k, v]): [string, string] => [k, String(v)])).toString()
    : '';
  const res = await fetch(`${BASE_URL}${path}${query}`, {
    method,
    headers: {
      'X-PIM-URL': PIM_URL,
      'X-PIM-TOKEN': token,
      'X-PIM-CLIENT-ID': CLIENT_ID,
      'Content-Type': 'application/json',
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await res.text();
  let data: any = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* keep the raw text */ }
  return { status: res.status, data, headers: res.headers };
}

// The cached PIM token may be expired or revoked before its TTL elapses; the
// platform then answers 401. The token is dropped and the call replayed once.
async function request(
  action: string,
  method: string,
  path: string,
  options: { body?: unknown; params?: Record<string, string | number> } = {},
): Promise<ApiResponse> {
  let res = await send(method, path, options);
  if (res.status === 401) {
    log(`${action} got HTTP 401 — invalidating the cached PIM token and retrying once`);
    await akeneoTokenProvider.invalidateToken();
    res = await send(method, path, options);
  }
  return res;
}

function assert2xx(res: ApiResponse, action: string): void {
  if (res.status < 200 || res.status >= 300) {
    const allow = res.headers.get('allow');
    const hint = res.status === 405 && allow ? ` (allowed methods: ${allow})` : '';
    throw new Error(`Event Platform ${action} failed (HTTP ${res.status})${hint}: ${JSON.stringify(res.data)}`);
  }
}

function publicBase(): string {
  return publicBaseUrl();
}

export function destinationUrl(): string {
  return `${publicBase()}/webhook/product-updated`;
}

export function notificationUrl(): string {
  return `${publicBase()}/webhook/notifications`;
}

// The notification webhook must be HTTPS (the platform rejects anything else),
// so a plain-http local run keeps the email channel only.
function notificationsSupported(): boolean {
  return notificationUrl().startsWith('https://');
}

// Subscriber `contact` block: status changes (suspended / revoked / resumed) go
// by email and to our notification webhook. Email stays so a human still hears
// about it when the app itself is what is down.
function contact(notificationSecret: string | null): Record<string, unknown> {
  if (!notificationSecret || !notificationsSupported()) {
    return { technical_email: TECHNICAL_EMAIL, notification_channels: ['email'] };
  }
  return {
    technical_email: TECHNICAL_EMAIL,
    notification_channels: ['email', 'webhook'],
    notification_webhook_url: notificationUrl(),
    notification_webhook_secret: notificationSecret,
  };
}

// Recovery bookkeeping reset whenever the subscription is replaced.
export const CLEARED_RECOVERY = {
  suspendedAt: null,
  suspensionSource: null,
  suspensionReason: null,
  resumeAttempts: 0,
  nextResumeAt: null,
  replayPending: false,
  nextReplayAt: null,
};

export async function currentSubscription(): Promise<Subscription | null> {
  return db.subscription.findUnique({ where: { id: 1 } });
}

// Ensures a subscriber exists, reusing the stored one if present.
export async function ensureSubscriber(): Promise<string> {
  const existing = await currentSubscription();
  if (existing?.subscriberId) return existing.subscriberId;

  const notificationSecret = notificationsSupported() ? crypto.randomBytes(32).toString('hex') : null;
  log(`POST /subscribers — creating subscriber "${SUBSCRIBER_NAME}"`);
  const res = await request('create subscriber', 'POST', '/subscribers', {
    body: { name: SUBSCRIBER_NAME, contact: contact(notificationSecret) },
  });
  assert2xx(res, 'create subscriber');

  const subscriberId = res.data?.id as string;
  const storedUrl = notificationSecret ? notificationUrl() : null;
  await db.subscription.upsert({
    where: { id: 1 },
    create: { id: 1, subscriberId, notificationSecret, notificationUrl: storedUrl },
    update: { subscriberId, notificationSecret, notificationUrl: storedUrl },
  });
  return subscriberId;
}

// Points the subscriber's status notifications at our webhook with a fresh
// secret. Skipped when the stored configuration already matches, unless `force`.
// Also what to call after APP_PUBLIC_URL changed.
export async function configureNotifications(force = false): Promise<{ changed: boolean; url: string | null }> {
  const record = await currentSubscription();
  if (!record?.subscriberId) return { changed: false, url: null };

  if (!notificationsSupported()) {
    log(`notification webhook needs an https APP_PUBLIC_URL (got ${publicBase() || 'none'}) — email only`);
    return { changed: false, url: null };
  }
  if (!force && record.notificationSecret && record.notificationUrl === notificationUrl()) {
    return { changed: false, url: record.notificationUrl };
  }

  // Stored before the PATCH: a notification signed with it may arrive as soon
  // as the platform accepts it.
  const notificationSecret = crypto.randomBytes(32).toString('hex');
  const previousSecret = record.notificationSecret;
  await db.subscription.update({ where: { id: 1 }, data: { notificationSecret } });

  const res = await request('configure notifications', 'PATCH', `/subscribers/${record.subscriberId}`, {
    body: { contact: contact(notificationSecret) },
  });
  if (res.status < 200 || res.status >= 300) {
    await db.subscription.update({ where: { id: 1 }, data: { notificationSecret: previousSecret } });
    assert2xx(res, 'configure notifications');
  }

  await db.subscription.update({ where: { id: 1 }, data: { notificationUrl: notificationUrl() } });
  return { changed: true, url: notificationUrl() };
}

export async function createSubscription(): Promise<Subscription> {
  requirePublicBaseUrl(); // the destination would otherwise be a bare path
  const subscriberId = await ensureSubscriber();
  const secretPrimary = crypto.randomBytes(32).toString('hex');
  const url = destinationUrl();

  log(`POST /subscribers/${subscriberId}/subscriptions — events=[${SUBSCRIBED_EVENTS.join(', ')}], destination=${url}`);
  const res = await request('create subscription', 'POST', `/subscribers/${subscriberId}/subscriptions`, {
    body: {
      source: 'pim',
      subject: PIM_URL,
      events: SUBSCRIBED_EVENTS,
      type: 'https',
      config: { url, secret: { primary: secretPrimary } },
    },
  });
  assert2xx(res, 'create subscription');

  const subscriptionId = (res.data?.id ?? res.data?.subscription_id) as string | undefined;
  const status = (res.data?.status ?? 'active') as string;
  const data = {
    subscriptionId,
    status,
    events: SUBSCRIBED_EVENTS,
    destinationUrl: url,
    secretPrimary,
    lastCheckedAt: new Date(),
  };
  return db.subscription.upsert({
    where: { id: 1 },
    create: { id: 1, subscriberId, ...data },
    update: { ...data, ...CLEARED_RECOVERY },
  });
}

// Deletes the subscription on the platform (a 404 counts as done) and clears it
// locally, keeping the subscriber so a new one can be created against it.
export async function deleteSubscription(): Promise<Subscription | null> {
  const record = await currentSubscription();
  if (!record?.subscriberId || !record.subscriptionId) return record;

  const res = await request('delete subscription', 'DELETE',
    `/subscribers/${record.subscriberId}/subscriptions/${record.subscriptionId}`);
  if (res.status !== 404) assert2xx(res, 'delete subscription');

  return db.subscription.update({
    where: { id: 1 },
    data: {
      subscriptionId: null,
      status: null,
      events: [],
      secretPrimary: null,
      lastCheckedAt: new Date(),
      ...CLEARED_RECOVERY,
    },
  });
}

// The platform has no edit-events endpoint: changing the event list or the
// destination means deleting and creating again.
export async function recreateSubscription(): Promise<Subscription> {
  await deleteSubscription();
  return createSubscription();
}

// Reads the live subscription status from the platform into the local record.
export async function refreshStatus(): Promise<Subscription | null> {
  const record = await currentSubscription();
  if (!record?.subscriberId) return record;

  const res = await request('refresh status', 'GET', `/subscribers/${record.subscriberId}/subscriptions`);
  if (res.status >= 200 && res.status < 300) {
    const list: any[] = Array.isArray(res.data) ? res.data : (res.data?.subscriptions ?? []);
    const sub = record.subscriptionId
      ? list.find(s => (s.id ?? s.subscription_id) === record.subscriptionId)
      : list[0];

    if (sub) {
      return db.subscription.update({
        where: { id: 1 },
        data: {
          subscriptionId: sub.id ?? sub.subscription_id ?? record.subscriptionId,
          status: sub.status ?? record.status,
          destinationUrl: sub.config?.url ?? record.destinationUrl,
          lastCheckedAt: new Date(),
        },
      });
    }
  } else {
    log(`status refresh returned HTTP ${res.status}`);
  }

  return db.subscription.update({ where: { id: 1 }, data: { lastCheckedAt: new Date() } });
}

// A suspended subscription is reactivated through the dedicated /resume action
// (empty POST): PATCHing the resource only edits its config.
export async function enableSubscription(): Promise<Subscription> {
  const record = await currentSubscription();
  if (!record?.subscriberId) throw new Error('No subscriber yet — create the subscription first.');
  if (!record.subscriptionId) return createSubscription();

  const res = await request('resume subscription', 'POST',
    `/subscribers/${record.subscriberId}/subscriptions/${record.subscriptionId}/resume`);
  assert2xx(res, 'resume subscription');

  // Don't assume 'active': the platform may suspend again right away if the
  // destination is still unhealthy.
  return (await refreshStatus()) ?? record;
}

// Suspends on purpose. Events sent meanwhile are captured by the platform (10
// days) and can be replayed after a resume: the easiest way to demo recovery.
export async function suspendSubscription(): Promise<Subscription> {
  const record = await currentSubscription();
  if (!record?.subscriberId || !record.subscriptionId) throw new Error('No subscription to suspend.');

  const res = await request('suspend subscription', 'POST',
    `/subscribers/${record.subscriberId}/subscriptions/${record.subscriptionId}/suspend`);
  assert2xx(res, 'suspend subscription');
  return (await refreshStatus()) ?? record;
}

// ---- capture & replay -------------------------------------------------------
// While a subscription is suspended the platform captures the events it would
// have delivered (10 days). Once active again they can be replayed: one
// pending/running replay at a time, one completed replay per UTC day.

export interface ReplayDryRun {
  as_of?: string;
  replayable_event_count: number;
  oldest_available_at?: string | null;
  newest_available_at?: string | null;
  replay_available: boolean;
  // subscription_suspended | replay_in_progress | daily_quota_consumed
  blocking_reason?: string | null;
}

export interface ReplayStatus {
  replay_id: string;
  // pending | running | completed | partial | aborted | failed | empty
  status: string;
  requested_at?: string | null;
  selection_cutoff?: string | null;
  last_progress_at?: string | null;
  completed_at?: string | null;
  claimed_count?: number;
  delivered_count?: number;
  retry_count?: number;
  expired_count?: number;
  terminal_reason?: string | null;
}

export const FINAL_REPLAY_STATUSES = ['completed', 'partial', 'aborted', 'failed'];

async function subscriptionPath(): Promise<string> {
  const record = await currentSubscription();
  if (!record?.subscriberId || !record.subscriptionId) {
    throw new Error('No subscription yet — create the subscription first.');
  }
  return `/subscribers/${record.subscriberId}/subscriptions/${record.subscriptionId}`;
}

export async function replayDryRun(): Promise<ReplayDryRun> {
  const res = await request('replay dry-run', 'GET', `${await subscriptionPath()}/replays/dry-run`);
  assert2xx(res, 'replay dry-run');
  return res.data as ReplayDryRun;
}

// 202 → a replay was created; 200 with status "empty" → nothing to replay;
// 409 → refused (still suspended, a replay in progress, daily quota used),
// reported as `conflict` so the caller can plan a later attempt.
export async function requestReplay(): Promise<{ replay: ReplayStatus | null; conflict: string | null }> {
  const path = await subscriptionPath();
  log(`POST ${path}/replays`);
  const res = await request('request replay', 'POST', `${path}/replays`);
  if (res.status === 409) {
    const detail = typeof res.data === 'string' ? res.data : (res.data?.message ?? res.data?.detail ?? JSON.stringify(res.data));
    return { replay: null, conflict: String(detail) };
  }
  assert2xx(res, 'request replay');
  return { replay: res.data as ReplayStatus, conflict: null };
}

export async function getReplay(replayId: string): Promise<ReplayStatus | null> {
  const res = await request('get replay', 'GET', `${await subscriptionPath()}/replays/${replayId}`);
  if (res.status === 404) return null;
  assert2xx(res, 'get replay');
  return res.data as ReplayStatus;
}

// ---- platform logs ----------------------------------------------------------

export interface PlatformLog {
  log_id: string;
  log_type: 'action' | 'error';
  timestamp: string;
  subscriber_id?: string;
  subscription_id?: string;
  operation?: string;
  error_type?: string;
  error_reason?: string;
  error_code?: number;
  error_message?: string;
  documentation_url?: string;
  request?: unknown;
  response?: unknown;
}

export interface PlatformLogFilters {
  page?: number;
  limit?: number;
  logType?: 'action' | 'error';
  errorReason?: string;
  // Drops the subscription filter so subscriber-level actions are listed too.
  allSubscriptions?: boolean;
}

// GET /logs — the platform's own record of deliveries, errors and actions
// (30-day retention, newest first), filtered on our subscriber/subscription.
export async function listPlatformLogs(filters: PlatformLogFilters = {}): Promise<PlatformLog[]> {
  const record = await currentSubscription();
  if (!record?.subscriberId) return [];

  const params: Record<string, string | number> = {
    page: filters.page ?? 1,
    limit: filters.limit ?? 25,
    order: 'desc',
    subscriber_id: record.subscriberId,
  };
  if (record.subscriptionId && !filters.allSubscriptions) params.subscription_id = record.subscriptionId;
  if (filters.logType) params.log_type = filters.logType;
  if (filters.errorReason) params.error_reason = filters.errorReason;

  const res = await request('list logs', 'GET', '/logs', { params });
  assert2xx(res, 'list logs');
  return (res.data?.items ?? []) as PlatformLog[];
}
