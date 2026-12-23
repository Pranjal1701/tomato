import { Router } from 'express';
import { validate } from '../../middleware/validate';
import { evalController } from './eval.controller';
import { createEvalActorsSchema } from './eval.schema';

const router = Router();

router.post('/actors', validate({ body: createEvalActorsSchema }), (req, res, next) =>
  evalController.createActors(req, res, next),
);

export default router;
