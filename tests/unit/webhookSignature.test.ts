import {
  computeWebhookSignature,
  parseSignatureHeader,
  verifyWebhookSignature,
} from '../../src/modules/payments/webhookSignature';
import { UnauthorizedError } from '../../src/common/errors';

describe('Payment Webhook HMAC-SHA256 Verification', () => {
  const secret = 'whsec_aiopen_r2_test';
  const rawBody = Buffer.from(
    '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"ord_1","amount":100}}',
    'utf8',
  );

  test('verifies a valid signature using raw request bytes', () => {
    const now = 1700000000;
    const sig = computeWebhookSignature(now, rawBody, secret);
    const header = `t=${now},v1=${sig}`;

    const result = verifyWebhookSignature({
      signatureHeader: header,
      rawBody,
      secret,
      toleranceSeconds: 300,
      nowUnixSeconds: now + 30,
    });

    expect(result.timestamp).toBe(now);
  });

  test('rejects tampered raw bytes even if JSON content is equivalent', () => {
    const now = 1700000000;
    const sig = computeWebhookSignature(now, rawBody, secret);
    const spacedRawBody = Buffer.from(
      '{ "id": "evt_1", "type": "payment.succeeded", "data": { "order_id": "ord_1", "amount": 100 } }',
      'utf8',
    );

    expect(() =>
      verifyWebhookSignature({
        signatureHeader: `t=${now},v1=${sig}`,
        rawBody: spacedRawBody,
        secret,
        toleranceSeconds: 300,
        nowUnixSeconds: now,
      }),
    ).toThrow(UnauthorizedError);
  });

  test('rejects wrong secret or forged signature', () => {
    const now = 1700000000;
    const badSig = computeWebhookSignature(now, rawBody, 'wrong_secret');

    expect(() =>
      verifyWebhookSignature({
        signatureHeader: `t=${now},v1=${badSig}`,
        rawBody,
        secret,
        toleranceSeconds: 300,
        nowUnixSeconds: now,
      }),
    ).toThrow(UnauthorizedError);
  });

  test('rejects stale timestamps outside tolerance window', () => {
    const oldTs = 1700000000;
    const sig = computeWebhookSignature(oldTs, rawBody, secret);

    expect(() =>
      verifyWebhookSignature({
        signatureHeader: `t=${oldTs},v1=${sig}`,
        rawBody,
        secret,
        toleranceSeconds: 300,
        nowUnixSeconds: oldTs + 301,
      }),
    ).toThrow(/tolerance/i);
  });

  test('rejects missing or malformed X-Signature header', () => {
    expect(() => parseSignatureHeader(undefined)).toThrow(UnauthorizedError);
    expect(() => parseSignatureHeader('invalid-header')).toThrow(UnauthorizedError);
    expect(() => parseSignatureHeader('t=abc,v1=deadbeef')).toThrow(UnauthorizedError);
    expect(() => parseSignatureHeader('t=1700000000')).toThrow(UnauthorizedError);
  });
});
