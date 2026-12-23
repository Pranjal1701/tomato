import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { supportController } from './support.controller';
import { supportAskSchema } from './support.schema';

const router = Router();

router.post('/ask', authenticate, validate({ body: supportAskSchema }), (req, res, next) =>
  supportController.ask(req, res, next),
);

export default router;
