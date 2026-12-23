import { z } from 'zod';

export const orderItemInputSchema = z.object({
  menuItemId: z.string().uuid(),
  quantity: z.number().int().min(1).max(50),
});

export const createOrderSchema = z.object({
  restaurantId: z.string().uuid(),
  items: z.array(orderItemInputSchema).min(1, 'Order must contain at least one item').max(50),
  deliveryAddress: z.string().min(1).max(300).optional(),
  deliveryLat: z.number().min(-90).max(90).optional(),
  deliveryLng: z.number().min(-180).max(180).optional(),
  notes: z.string().max(500).optional(),
  // Deliberately ignored on server: clients may send total/amount but we always recompute.
  total: z.number().optional(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export const orderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
