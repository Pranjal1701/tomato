import { z } from 'zod';

export const riderIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const riderOfferParamsSchema = z.object({
  id: z.string().uuid(),
  offerId: z.string().uuid(),
});

export const updateRiderLocationSchema = z.object({
  lat: z.number().finite().min(-90, 'lat must be >= -90').max(90, 'lat must be <= 90'),
  lng: z.number().finite().min(-180, 'lng must be >= -180').max(180, 'lng must be <= 180'),
});

export type UpdateRiderLocationInput = z.infer<typeof updateRiderLocationSchema>;
