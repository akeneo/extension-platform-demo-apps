// This app's public base URL (APP_PUBLIC_URL), where the Event Platform
// delivers events and status notifications. Required for the Event Platform
// feature: there is no fallback, each environment sets its own.
export function publicBaseUrl(): string {
  return (process.env.APP_PUBLIC_URL ?? '').trim().replace(/\/$/, '');
}

export function requirePublicBaseUrl(): string {
  const url = publicBaseUrl();
  if (!url) {
    throw new Error('APP_PUBLIC_URL is not set — set it to this app\'s public https URL before subscribing to the Event Platform.');
  }
  return url;
}
