import { NextFunction, Request, Response } from 'express';
import { env } from '../../config/env';
import { BadRequestError } from '../../common/errors';
import { paymentWebhookSchema } from './payments.schema';
import { paymentsService } from './payments.service';
import { verifyWebhookSignature } from './webhookSignature';

export class PaymentsController {
  async handleWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const rawBody = req.rawBody;
      if (!rawBody) {
        throw new BadRequestError('MISSING_RAW_BODY', 'Raw HTTP request body is required for signature verification');
      }

      const signatureHeader = req.header('X-Signature') ?? req.header('x-signature');

      // ALWAYS verify HMAC-SHA256 signature and timestamp BEFORE parsing/validating payload
      // so forged requests always receive 401 and never leak schema details.
      verifyWebhookSignature({
        signatureHeader,
        rawBody,
        secret: env.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
      });

      const payload = paymentWebhookSchema.parse(req.body);

      const result = await paymentsService.processWebhook({
        rawBody,
        signatureHeader,
        payload,
        secret: env.PAYMENT_WEBHOOK_SECRET,
        toleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
        skipSignatureVerification: true,
      });

      res.status(200).json({
        success: true,
        ...result,
      });
    } catch (err) {
      next(err);
    }
  }
}

export const paymentsController = new PaymentsController();
