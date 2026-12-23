import { NextFunction, Request, Response } from 'express';
import { BadRequestError } from '../../common/errors';
import { ordersService } from './orders.service';

export class OrdersController {
  async createOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const idempotencyKey = req.header('Idempotency-Key') ?? req.header('idempotency-key');
      if (!idempotencyKey || idempotencyKey.trim().length === 0) {
        throw new BadRequestError(
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required',
        );
      }

      const result = await ordersService.createOrder(req.body, idempotencyKey, req.user!);
      if (result.replayed) {
        res.setHeader('X-Idempotent-Replay', 'true');
      }
      res.status(result.statusCode).json(result.body);
    } catch (err) {
      next(err);
    }
  }

  async updateStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ordersService.updateOrderStatus(String(req.params.id), req.body, req.user!);
      res.status(200).json({ success: true, order: result, ...result });
    } catch (err) {
      next(err);
    }
  }

  async getOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const order = await ordersService.getOrderById(String(req.params.id), req.user!);
      res.status(200).json({ success: true, order, ...order });
    } catch (err) {
      next(err);
    }
  }
}

export const ordersController = new OrdersController();
