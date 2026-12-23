import { AuthUser } from '../../common/types';
import { synthesizeGroundedAnswer } from './support.llm';
import { SupportAskInput } from './support.schema';
import {
  calculate_delivery_eta,
  classify_order_delay,
  get_order_details,
  get_order_status,
  get_order_timeline,
  get_rider_location,
  ToolCallRecord,
} from './support.tools';

export class SupportService {
  async ask(input: SupportAskInput, actor: AuthUser) {
    const orderId = input.orderId ?? input.order_id ?? null;
    const toolCalls: ToolCallRecord[] = [];

    if (!orderId) {
      const synthesized = await synthesizeGroundedAnswer({
        question: input.question,
        orderId: null,
        orderDetails: null,
        orderStatus: null,
        riderLocation: null,
        eta: null,
        timeline: null,
        delayClassification: null,
      });

      return {
        success: true,
        orderId: null,
        answer: synthesized.answer,
        source: synthesized.source,
        delayClassification: null,
        toolCalls,
      };
    }

    const customerScope = actor.role === 'CUSTOMER' ? actor.customerId : undefined;

    // Step 1: Always validate order existence and full role/ownership scope before any other tool call.
    const orderDetails = await get_order_details(orderId, customerScope, {
      role: actor.role,
      customerId: actor.customerId,
      restaurantId: actor.restaurantId,
      riderId: actor.riderId,
    });
    toolCalls.push({
      tool: 'get_order_details',
      args: { order_id: orderId, customer_id: customerScope ?? null },
      result: orderDetails,
    });

    if (!orderDetails.found) {
      const synthesized = await synthesizeGroundedAnswer({
        question: input.question,
        orderId,
        orderDetails,
        orderStatus: null,
        riderLocation: null,
        eta: null,
        timeline: null,
        delayClassification: null,
      });

      return {
        success: true,
        orderId,
        answer: synthesized.answer,
        source: synthesized.source,
        delayClassification: null,
        toolCalls,
      };
    }

    // Step 2: Invoke remaining grounded backend tools in parallel.
    const [orderStatus, riderLocation, eta, timeline, delayClassification] = await Promise.all([
      get_order_status(orderId),
      get_rider_location(orderId),
      calculate_delivery_eta(orderId),
      get_order_timeline(orderId),
      classify_order_delay(orderId),
    ]);

    toolCalls.push(
      { tool: 'get_order_status', args: { order_id: orderId }, result: orderStatus },
      { tool: 'get_rider_location', args: { order_id: orderId }, result: riderLocation },
      { tool: 'calculate_delivery_eta', args: { order_id: orderId }, result: eta },
      { tool: 'get_order_timeline', args: { order_id: orderId }, result: timeline },
      { tool: 'classify_order_delay', args: { order_id: orderId }, result: delayClassification },
    );

    const synthesized = await synthesizeGroundedAnswer({
      question: input.question,
      orderId,
      orderDetails,
      orderStatus,
      riderLocation,
      eta,
      timeline,
      delayClassification,
    });

    return {
      success: true,
      orderId,
      answer: synthesized.answer,
      source: synthesized.source,
      delayClassification,
      data: {
        status: orderStatus,
        riderLocation,
        eta,
        timeline,
      },
      toolCalls,
    };
  }
}

export const supportService = new SupportService();
