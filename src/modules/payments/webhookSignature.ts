import crypto from 'crypto';
import { UnauthorizedError } from '../../common/errors';

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

/**
 * Parses `X-Signature: t=<unix_seconds>,v1=<hex_signature>` (supports multiple v1 values).
 */
export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new UnauthorizedError('Missing X-Signature header', 'MISSING_SIGNATURE');
  }

  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of headerValue.split(',')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();

    if (key === 't') {
      if (!/^\d+$/.test(value)) {
        throw new UnauthorizedError('Invalid timestamp in X-Signature header', 'INVALID_SIGNATURE');
      }
      timestamp = Number.parseInt(value, 10);
    } else if (key === 'v1' && value.length > 0) {
      signatures.push(value.toLowerCase());
    }
  }

  if (timestamp === null || signatures.length === 0) {
    throw new UnauthorizedError(
      'Malformed X-Signature header; expected t=<unix_seconds>,v1=<hex_signature>',
      'INVALID_SIGNATURE',
    );
  }

  return { timestamp, signatures };
}

export function computeWebhookSignature(
  timestamp: number,
  rawBody: Buffer | string,
  secret: string,
): string {
  const bodyString = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const signedPayload = `${timestamp}.${bodyString}`;
  return crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
}

export function timingSafeHexEquals(expectedHex: string, receivedHex: string): boolean {
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'utf8');
  const receivedBuf = Buffer.from(receivedHex.toLowerCase(), 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

export function verifyWebhookSignature(params: {
  signatureHeader: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSeconds: number;
  nowUnixSeconds?: number;
}): { timestamp: number } {
  const { signatureHeader, rawBody, secret, toleranceSeconds } = params;
  const nowUnix = params.nowUnixSeconds ?? Math.floor(Date.now() / 1000);

  const parsed = parseSignatureHeader(signatureHeader);

  if (Math.abs(nowUnix - parsed.timestamp) > toleranceSeconds) {
    throw new UnauthorizedError(
      'Webhook timestamp is outside the allowed tolerance window',
      'STALE_WEBHOOK_TIMESTAMP',
    );
  }

  const expectedSignature = computeWebhookSignature(parsed.timestamp, rawBody, secret);
  const valid = parsed.signatures.some((sig) => timingSafeHexEquals(expectedSignature, sig));

  if (!valid) {
    throw new UnauthorizedError('Invalid webhook signature', 'INVALID_SIGNATURE');
  }

  return { timestamp: parsed.timestamp };
}
