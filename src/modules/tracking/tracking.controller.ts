import { NextFunction, Request, Response } from 'express';
import { trackingService } from './tracking.service';

export class TrackingController {
  async trackOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const lastEventId = req.header('Last-Event-ID') ?? undefined;
      await trackingService.streamOrderTracking(
        String(req.params.id),
        req.user!,
        res,
        (cleanup) => {
          req.on('close', cleanup);
          res.on('error', cleanup);
        },
        lastEventId,
      );
    } catch (err) {
      next(err);
    }
  }
}

export const trackingController = new TrackingController();
