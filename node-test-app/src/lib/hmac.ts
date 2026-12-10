import * as crypto from 'crypto';

// Checks a hex-encoded HMAC-SHA256 signature of `body` against each secret, in
// constant time. Both the event deliveries and the status notifications of the
// Event Platform are signed this way.
export function hmacValid(body: string, signature: string, secrets: string[]): boolean {
  if (!signature) return false;
  for (const secret of secrets) {
    const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
    try {
      if (expected.length === signature.length &&
          crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) {
        return true;
      }
    } catch { /* length mismatch */ }
  }
  return false;
}
