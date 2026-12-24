import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate';
import { dispatchService } from './dispatch.service';

const surgeQuerySchema = z.object({
  lat: z.coerce.number().finite().min(-90).max(90).default(28.6139),
  lng: z.coerce.number().finite().min(-180).max(180).default(77.209),
});

const router = Router();

router.get('/surge', validate({ query: surgeQuerySchema }), async (req, res, next) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const metrics = await dispatchService.getSurgeStatus({ lat, lng });
    res.status(200).json({ success: true, ...metrics });
  } catch (err) {
    next(err);
  }
});

export default router;
