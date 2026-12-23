import { Router } from 'express';
import { authenticate } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { authController } from './auth.controller';
import { loginSchema, registerSchema } from './auth.schema';

const router = Router();

router.post('/register', validate({ body: registerSchema }), (req, res, next) =>
  authController.register(req, res, next),
);

router.post('/login', validate({ body: loginSchema }), (req, res, next) =>
  authController.login(req, res, next),
);

router.get('/me', authenticate, (req, res, next) => authController.me(req, res, next));

export default router;
