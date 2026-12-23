import { NextFunction, Request, Response } from 'express';
import { dispatchService } from '../dispatch/dispatch.service';
import { ridersService } from './riders.service';

export class RidersController {
  async updateLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ridersService.updateRiderLocation(
        String(req.params.id),
        req.body.lat,
        req.body.lng,
        req.user!,
      );
      res.status(200).json({ success: true, ...result });
    } catch (err) {
      next(err);
    }
  }

  async getOffers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ridersService.getRiderOffers(String(req.params.id), req.user!);
      // Exact required response shape: { offers: [{ offer_id, order_id }] }
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }

  async acceptOffer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await dispatchService.acceptOffer(
        String(req.params.id),
        String(req.params.offerId),
        req.user!,
      );
      res.status(200).json({ success: true, assignment: result, ...result });
    } catch (err) {
      next(err);
    }
  }
}

export const ridersController = new RidersController();
