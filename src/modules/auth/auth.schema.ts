import { z } from 'zod';

export const registerSchema = z.object({
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(128),
  name: z.string().min(1).max(120).trim(),
  phone: z.string().min(5).max(20).optional(),
  role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER']),
  // Optional customer fields
  defaultAddress: z.string().max(300).optional(),
  defaultLat: z.number().min(-90).max(90).optional(),
  defaultLng: z.number().min(-180).max(180).optional(),
  // Optional restaurant fields
  restaurantName: z.string().min(1).max(150).optional(),
  restaurantAddress: z.string().min(1).max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  avgPrepMinutes: z.number().int().positive().max(180).optional(),
  // Optional rider fields
  capacity: z.number().int().min(1).max(10).optional(),
  vehicleType: z.string().min(1).max(30).optional(),
});

export const loginSchema = z.object({
  email: z.string().email().toLowerCase().trim(),
  password: z.string().min(1),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
