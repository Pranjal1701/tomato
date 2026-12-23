import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { DelayClassificationResult } from '../analytics/delayClassifier';

export interface GroundedSupportContext {
  question: string;
  orderId: string | null;
  orderDetails: Record<string, unknown> | null;
  orderStatus: Record<string, unknown> | null;
  riderLocation: Record<string, unknown> | null;
  eta: Record<string, unknown> | null;
  timeline: Record<string, unknown> | null;
  delayClassification: DelayClassificationResult | null;
}

export interface LlmSynthesisResult {
  answer: string;
  source: 'openai' | 'gemini' | 'deterministic_fallback';
}

export function buildDeterministicAnswer(ctx: GroundedSupportContext): string {
  if (!ctx.orderId) {
    return 'I need an order ID to look up real-time order status, rider location, ETA, or delay reasons. Please provide your order ID.';
  }

  if (!ctx.orderDetails || ctx.orderDetails.found === false) {
    return 'That order information is unavailable. Please double-check the order ID and verify that it belongs to your account.';
  }

  const parts: string[] = [];
  const status = String(ctx.orderStatus?.status ?? ctx.orderDetails.status ?? 'UNKNOWN');
  const paymentStatus = String(ctx.orderStatus?.paymentStatus ?? ctx.orderDetails.paymentStatus ?? 'UNKNOWN');

  parts.push(`Order ${ctx.orderId} is currently in ${status} status (payment: ${paymentStatus}).`);

  if (ctx.eta && ctx.eta.available && typeof ctx.eta.etaMinutes === 'number') {
    if (status === 'DELIVERED') {
      parts.push('Your order has already been delivered.');
    } else {
      parts.push(`The estimated time remaining is ${ctx.eta.etaMinutes} minutes.`);
    }
  } else if (status === 'CANCELLED') {
    parts.push('This order was cancelled, so no delivery ETA is available.');
  }

  if (ctx.riderLocation && ctx.riderLocation.available) {
    const onlineText = ctx.riderLocation.isOnline ? 'online' : 'last seen offline';
    parts.push(
      `Your assigned rider (${ctx.riderLocation.riderId}) is ${onlineText} near coordinates (${Number(ctx.riderLocation.lat).toFixed(4)}, ${Number(ctx.riderLocation.lng).toFixed(4)}).`,
    );
  } else if (status !== 'DELIVERED' && status !== 'CANCELLED') {
    parts.push('Live rider location is currently unavailable because no rider location has been recorded or no rider is assigned yet.');
  }

  const lowerQ = ctx.question.toLowerCase();
  if (
    ctx.delayClassification &&
    (lowerQ.includes('late') ||
      lowerQ.includes('delay') ||
      lowerQ.includes('why') ||
      lowerQ.includes('slow') ||
      ctx.delayClassification.isDelayed)
  ) {
    parts.push(
      `Delay analysis (${ctx.delayClassification.category}, confidence: ${ctx.delayClassification.confidence}): ${ctx.delayClassification.reason}`,
    );
  }

  return parts.join(' ');
}

const SYSTEM_PROMPT = [
  'You are Tomato customer support.',
  'STRICT GROUNDING RULE: Only state facts that appear verbatim in the JSON tool results provided.',
  'Never invent or estimate order statuses, rider locations, delivery progress, or ETAs.',
  'Never claim confirmed traffic congestion unless live traffic data is explicitly present in the tool output.',
  'If any piece of information is marked unavailable or missing, explicitly state that it is unavailable.',
  'Keep the reply concise, helpful, and accurate.',
].join(' ');

export async function synthesizeGroundedAnswer(
  ctx: GroundedSupportContext,
): Promise<LlmSynthesisResult> {
  const userPayload = JSON.stringify({
    question: ctx.question,
    retrievedData: {
      orderDetails: ctx.orderDetails,
      orderStatus: ctx.orderStatus,
      riderLocation: ctx.riderLocation,
      eta: ctx.eta,
      timeline: ctx.timeline,
      delayClassification: ctx.delayClassification,
    },
  });

  if (env.AI_PROVIDER === 'openai' && env.OPENAI_API_KEY) {
    try {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: env.OPENAI_MODEL,
          temperature: 0,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: userPayload },
          ],
        }),
      });

      if (response.ok) {
        const json = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = json.choices?.[0]?.message?.content?.trim();
        if (content) {
          return { answer: content, source: 'openai' };
        }
      }
      logger.warn({ status: response.status }, 'OpenAI response unsuccessful; using deterministic fallback');
    } catch (err) {
      logger.warn({ err }, 'OpenAI call failed; using deterministic fallback');
    }
  }

  if (env.AI_PROVIDER === 'gemini' && env.GEMINI_API_KEY) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(env.GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [{ text: `${SYSTEM_PROMPT}\n\n${userPayload}` }],
            },
          ],
          generationConfig: { temperature: 0 },
        }),
      });

      if (response.ok) {
        const json = (await response.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const content = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (content) {
          return { answer: content, source: 'gemini' };
        }
      }
      logger.warn({ status: response.status }, 'Gemini response unsuccessful; using deterministic fallback');
    } catch (err) {
      logger.warn({ err }, 'Gemini call failed; using deterministic fallback');
    }
  }

  return {
    answer: buildDeterministicAnswer(ctx),
    source: 'deterministic_fallback',
  };
}
