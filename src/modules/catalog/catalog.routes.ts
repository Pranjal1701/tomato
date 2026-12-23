import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { catalogController } from './catalog.controller';
import {
  createMenuItemSchema,
  restaurantIdParamsSchema,
  updateRestaurantSchema,
} from './catalog.schema';

const router = Router();

router.get('/restaurants', (req, res, next) => catalogController.listRestaurants(req, res, next));

router.get('/restaurants/:id', validate({ params: restaurantIdParamsSchema }), (req, res, next) =>
  catalogController.getRestaurant(req, res, next),
);

router.patch(
  '/restaurants/:id',
  authenticate,
  authorize('RESTAURANT', 'ADMIN'),
  validate({ params: restaurantIdParamsSchema, body: updateRestaurantSchema }),
  (req, res, next) => catalogController.updateRestaurant(req, res, next),
);

router.post(
  '/restaurants/:id/items',
  authenticate,
  authorize('RESTAURANT', 'ADMIN'),
  validate({ params: restaurantIdParamsSchema, body: createMenuItemSchema }),
  (req, res, next) => catalogController.addMenuItem(req, res, next),
);

router.get(
  '/customers/:id',
  authenticate,
  authorize('CUSTOMER', 'ADMIN'),
  validate({ params: restaurantIdParamsSchema }),
  (req, res, next) => catalogController.getCustomer(req, res, next),
);

export default router;
