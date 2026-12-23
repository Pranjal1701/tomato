import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { orderIdParamsSchema } from '../orders/orders.schema';
import { trackingController } from './tracking.controller';

const router = Router();

router.get(
  '/:id/track',
  authenticate,
  validate({ params: orderIdParamsSchema }),
  (req, res, next) => trackingController.trackOrder(req, res, next),
);

export default router;
