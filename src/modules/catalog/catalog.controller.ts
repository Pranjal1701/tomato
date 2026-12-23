import { NextFunction, Request, Response } from 'express';
import { catalogService } from './catalog.service';

export class CatalogController {
  async listRestaurants(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const restaurants = await catalogService.listRestaurants();
      res.status(200).json({ success: true, restaurants });
    } catch (err) {
      next(err);
    }
  }

  async getRestaurant(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const restaurant = await catalogService.getRestaurant(String(req.params.id));
      res.status(200).json({ success: true, restaurant });
    } catch (err) {
      next(err);
    }
  }

  async updateRestaurant(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const restaurant = await catalogService.updateRestaurant(
        String(req.params.id),
        req.user!,
        req.body,
      );
      res.status(200).json({ success: true, restaurant });
    } catch (err) {
      next(err);
    }
  }

  async addMenuItem(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const item = await catalogService.addMenuItem(String(req.params.id), req.user!, req.body);
      res.status(201).json({ success: true, item });
    } catch (err) {
      next(err);
    }
  }

  async getCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const customer = await catalogService.getCustomer(String(req.params.id), req.user!);
      res.status(200).json({ success: true, customer });
    } catch (err) {
      next(err);
    }
  }
}

export const catalogController = new CatalogController();
