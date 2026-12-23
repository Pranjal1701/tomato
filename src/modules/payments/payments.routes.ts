import { Router } from 'express';
import { paymentsController } from './payments.controller';

const router = Router();

router.post('/webhook', (req, res, next) => paymentsController.handleWebhook(req, res, next));

export default router;
