import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { ridersController } from './riders.controller';
import {
  riderIdParamsSchema,
  riderOfferParamsSchema,
  updateRiderLocationSchema,
} from './riders.schema';

const router = Router();

router.post(
  '/:id/location',
  authenticate,
  validate({ params: riderIdParamsSchema, body: updateRiderLocationSchema }),
  (req, res, next) => ridersController.updateLocation(req, res, next),
);

router.get(
  '/:id/offers',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderIdParamsSchema }),
  (req, res, next) => ridersController.getOffers(req, res, next),
);

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  authorize('RIDER', 'ADMIN'),
  validate({ params: riderOfferParamsSchema }),
  (req, res, next) => ridersController.acceptOffer(req, res, next),
);

export default router;
