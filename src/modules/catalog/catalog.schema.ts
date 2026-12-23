import { z } from 'zod';

export const createMenuItemSchema = z.object({
  name: z.string().min(1).max(150).trim(),
  description: z.string().max(500).optional(),
  price: z.number().positive().max(100000),
  isAvailable: z.boolean().optional().default(true),
});

export const updateRestaurantSchema = z.object({
  name: z.string().min(1).max(150).trim().optional(),
  address: z.string().min(1).max(300).trim().optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  isOpen: z.boolean().optional(),
  avgPrepMinutes: z.number().int().positive().max(180).optional(),
});

export const restaurantIdParamsSchema = z.object({
  id: z.string().uuid(),
});
