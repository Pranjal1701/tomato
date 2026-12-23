import { NextFunction, Request, Response } from 'express';
import { evalService } from './eval.service';

export class EvalController {
  async createActors(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await evalService.createActors(req.body);
      // Exact required response shape: { riders: [{ id, token, capacity }], restaurants: [{ id, token }], customers: [{ id, token }] }
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  }
}

export const evalController = new EvalController();
