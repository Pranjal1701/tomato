import { Prisma } from '@prisma/client';
import {
  ConflictError,
  NotFoundError,
  UnprocessableEntityError,
} from '../../common/errors';
import { prisma } from '../../config/prisma';
import { PaymentWebhookPayload } from './payments.schema';
import { verifyWebhookSignature } from './webhookSignature';

const SUPPORTED_EVENT_TYPES = new Set([
  'payment.succeeded',
  'payment.failed',
  'payment.refunded',
]);

function toExactCents(value: Prisma.Decimal | string | number): string {
  return new Prisma.Decimal(value.toString()).mul(100).round().toFixed(0);
}

export class PaymentsService {
  async processWebhook(params: {
    rawBody: Buffer;
    signatureHeader: string | undefined;
    payload: PaymentWebhookPayload;
    secret: string;
    toleranceSeconds: number;
    skipSignatureVerification?: boolean;
  }) {
    if (!params.skipSignatureVerification) {
      verifyWebhookSignature({
        signatureHeader: params.signatureHeader,
        rawBody: params.rawBody,
        secret: params.secret,
        toleranceSeconds: params.toleranceSeconds,
      });
    }

    const { id: eventId, type: eventType, data } = params.payload;
    const orderId = data.order_id;

    try {
      const result = await prisma.$transaction(async (tx) => {
        // 1. Insert webhook event first — unique constraint on event_id rejects replays atomically.
        const webhookEvent = await tx.paymentWebhookEvent.create({
          data: {
            eventId,
            eventType,
            orderId,
            amount: new Prisma.Decimal(data.amount),
            signatureHeader: params.signatureHeader ?? '',
            payload: params.payload as unknown as Prisma.InputJsonValue,
            processed: false,
          },
        });

        // Acknowledge unsupported event types without mutating order/payment state.
        if (!SUPPORTED_EVENT_TYPES.has(eventType)) {
          await tx.paymentWebhookEvent.update({
            where: { id: webhookEvent.id },
            data: { processed: false, processedAt: new Date() },
          });
          return {
            eventId,
            eventType,
            orderId,
            amount: data.amount,
            processed: false,
            ignored: true,
          };
        }

        // 2. Lock the target order row for update to serialize concurrent payment events.
        const lockedOrders = await tx.$queryRaw<
          Array<{
            id: string;
            total: Prisma.Decimal | string;
            payment_status: string;
            status: string;
          }>
        >`
          SELECT id, total, payment_status, status
          FROM orders
          WHERE id = ${orderId}
          FOR UPDATE
        `;

        if (lockedOrders.length === 0) {
          throw new NotFoundError('Order', 'ORDER_NOT_FOUND');
        }

        const order = lockedOrders[0];
        const expectedTotalCents = toExactCents(order.total);
        const receivedAmountCents = toExactCents(data.amount);

        if (expectedTotalCents !== receivedAmountCents) {
          throw new UnprocessableEntityError(
            'PAYMENT_AMOUNT_MISMATCH',
            `Webhook payment amount (${data.amount}) does not match order total (${Number(order.total)})`,
          );
        }

        if (eventType === 'payment.succeeded') {
          if (order.payment_status === 'SUCCEEDED') {
            throw new ConflictError(
              'ORDER_ALREADY_PAID',
              `Order '${orderId}' has already been paid`,
            );
          }

          const existingPending = await tx.payment.findFirst({
            where: { orderId, status: 'PENDING' },
            orderBy: { createdAt: 'desc' },
          });

          if (existingPending) {
            await tx.payment.update({
              where: { id: existingPending.id },
              data: {
                amount: new Prisma.Decimal(data.amount),
                currency: data.currency ?? existingPending.currency,
                status: 'SUCCEEDED',
                providerRef: data.provider_ref ?? null,
                webhookEventId: eventId,
                paidAt: new Date(),
              },
            });
          } else {
            await tx.payment.create({
              data: {
                orderId,
                amount: new Prisma.Decimal(data.amount),
                currency: data.currency ?? 'INR',
                status: 'SUCCEEDED',
                providerRef: data.provider_ref ?? null,
                webhookEventId: eventId,
                paidAt: new Date(),
              },
            });
          }

          await tx.order.update({
            where: { id: orderId },
            data: {
              paymentStatus: 'SUCCEEDED',
              version: { increment: 1 },
            },
          });
        } else if (eventType === 'payment.failed') {
          await tx.payment.create({
            data: {
              orderId,
              amount: new Prisma.Decimal(data.amount),
              currency: data.currency ?? 'INR',
              status: 'FAILED',
              providerRef: data.provider_ref ?? null,
              webhookEventId: eventId,
            },
          });

          if (order.payment_status !== 'SUCCEEDED') {
            await tx.order.update({
              where: { id: orderId },
              data: {
                paymentStatus: 'FAILED',
                version: { increment: 1 },
              },
            });
          }
        } else if (eventType === 'payment.refunded') {
          await tx.payment.create({
            data: {
              orderId,
              amount: new Prisma.Decimal(data.amount),
              currency: data.currency ?? 'INR',
              status: 'REFUNDED',
              providerRef: data.provider_ref ?? null,
              webhookEventId: eventId,
            },
          });

          await tx.order.update({
            where: { id: orderId },
            data: {
              paymentStatus: 'REFUNDED',
              version: { increment: 1 },
            },
          });
        }

        await tx.paymentWebhookEvent.update({
          where: { id: webhookEvent.id },
          data: {
            processed: true,
            processedAt: new Date(),
          },
        });

        return {
          eventId,
          eventType,
          orderId,
          amount: data.amount,
          processed: true,
        };
      });

      return result;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictError(
          'DUPLICATE_WEBHOOK_EVENT',
          `Webhook event '${eventId}' has already been processed`,
        );
      }
      throw err;
    }
  }
}

export const paymentsService = new PaymentsService();
