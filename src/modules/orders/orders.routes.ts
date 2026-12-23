import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { ordersController } from './orders.controller';
import {
  createOrderSchema,
  orderIdParamsSchema,
  updateOrderStatusSchema,
} from './orders.schema';

const router = Router();

router.post(
  '/',
  authenticate,
  authorize('CUSTOMER'),
  validate({ body: createOrderSchema }),
  (req, res, next) => ordersController.createOrder(req, res, next),
);

router.get(
  '/:id',
  authenticate,
  validate({ params: orderIdParamsSchema }),
  (req, res, next) => ordersController.getOrder(req, res, next),
);

router.post(
  '/:id/status',
  authenticate,
  validate({ params: orderIdParamsSchema, body: updateOrderStatusSchema }),
  (req, res, next) => ordersController.updateStatus(req, res, next),
);

export default router;
