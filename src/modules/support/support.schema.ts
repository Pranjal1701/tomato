import { z } from 'zod';

export const supportAskSchema = z.object({
  orderId: z.string().uuid().optional(),
  order_id: z.string().uuid().optional(),
  question: z.string().min(1, 'question is required').max(1000).trim(),
});

export type SupportAskInput = z.infer<typeof supportAskSchema>;
