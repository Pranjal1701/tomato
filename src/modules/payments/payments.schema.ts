import { z } from 'zod';

export const paymentWebhookSchema = z.object({
  id: z.string().min(1, 'Webhook event id is required').max(255),
  type: z.string().min(1, 'Webhook event type is required').max(100),
  data: z.object({
    order_id: z.string().min(1, 'data.order_id is required'),
    amount: z.number().finite().positive('data.amount must be positive'),
    currency: z.string().max(10).optional(),
    provider_ref: z.string().max(255).optional(),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookSchema>;
