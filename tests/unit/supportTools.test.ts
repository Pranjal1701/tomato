import { buildDeterministicAnswer } from '../../src/modules/support/support.llm';

describe('AI Support Grounded Synthesis', () => {
  test('never fabricates details when order data is unavailable', () => {
    const answer = buildDeterministicAnswer({
      question: 'Where is my order?',
      orderId: 'missing-id',
      orderDetails: { found: false },
      orderStatus: null,
      riderLocation: null,
      eta: null,
      timeline: null,
      delayClassification: null,
    });

    expect(answer.toLowerCase()).toContain('unavailable');
    expect(answer).not.toContain('PICKED_UP');
    expect(answer).not.toContain('minutes');
  });

  test('strictly reflects retrieved status, rider coordinates, ETA, and delay classification', () => {
    const answer = buildDeterministicAnswer({
      question: 'Why is my order late?',
      orderId: 'ord-123',
      orderDetails: { found: true, status: 'READY', paymentStatus: 'SUCCEEDED' },
      orderStatus: { found: true, status: 'READY', paymentStatus: 'SUCCEEDED' },
      riderLocation: {
        available: true,
        riderId: 'rider-7',
        lat: 28.6139,
        lng: 77.209,
        isOnline: true,
      },
      eta: { available: true, etaMinutes: 14 },
      timeline: { found: true, events: [] },
      delayClassification: {
        category: 'RESTAURANT_PREP_DELAY',
        isDelayed: true,
        confidence: 'HIGH',
        reason: 'Restaurant preparation took 28 minutes, exceeding expected baseline (15 min).',
        evidence: {},
      },
    });

    expect(answer).toContain('ord-123');
    expect(answer).toContain('READY');
    expect(answer).toContain('14 minutes');
    expect(answer).toContain('rider-7');
    expect(answer).toContain('28.6139');
    expect(answer).toContain('RESTAURANT_PREP_DELAY');
  });

  test('asks for orderId when missing', () => {
    const answer = buildDeterministicAnswer({
      question: 'Where is my food?',
      orderId: null,
      orderDetails: null,
      orderStatus: null,
      riderLocation: null,
      eta: null,
      timeline: null,
      delayClassification: null,
    });

    expect(answer.toLowerCase()).toContain('order id');
  });
});
