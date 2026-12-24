export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Food Delivery API',
    version: '1.0.0',
    description:
      'Production-quality backend API for the Tomato food delivery platform featuring idempotent orders, transactional state transitions, HMAC-verified webhooks, Redis GEO rider tracking, concurrent BullMQ dispatch, SSE live tracking, and grounded AI support.',
  },
  servers: [
    {
      url: 'http://localhost:3000',
      description: 'Local development server',
    },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string', example: 'Human-readable error message' },
            },
          },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurantId', 'items'],
        properties: {
          restaurantId: { type: 'string', format: 'uuid' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['menuItemId', 'quantity'],
              properties: {
                menuItemId: { type: 'string', format: 'uuid' },
                quantity: { type: 'integer', minimum: 1 },
              },
            },
          },
          deliveryAddress: { type: 'string' },
          deliveryLat: { type: 'number', minimum: -90, maximum: 90 },
          deliveryLng: { type: 'number', minimum: -180, maximum: 180 },
          notes: { type: 'string' },
        },
      },
      OrderStatusRequest: {
        type: 'object',
        required: ['status'],
        properties: {
          status: {
            type: 'string',
            enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          reason: { type: 'string' },
        },
      },
      RiderLocationRequest: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: {
          lat: { type: 'number', minimum: -90, maximum: 90, example: 28.6139 },
          lng: { type: 'number', minimum: -180, maximum: 180, example: 77.209 },
        },
      },
      PaymentWebhookRequest: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', example: 'evt_123' },
          type: 'string',
          data: {
            type: 'object',
            required: ['order_id', 'amount'],
            properties: {
              order_id: { type: 'string', format: 'uuid' },
              amount: { type: 'number', example: 100 },
            },
          },
        },
      },
      SupportAskRequest: {
        type: 'object',
        required: ['question'],
        properties: {
          orderId: { type: 'string', format: 'uuid' },
          question: { type: 'string', example: 'Where is my order?' },
        },
      },
      EvalActorsRequest: {
        type: 'object',
        properties: {
          riders: { type: 'integer', example: 100 },
          restaurants: { type: 'integer', example: 10 },
          customers: { type: 'integer', example: 100 },
          near: {
            type: 'object',
            properties: {
              lat: { type: 'number', example: 28.6139 },
              lng: { type: 'number', example: 77.209 },
            },
          },
          rider_capacity: { type: 'integer', example: 2 },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check',
        tags: ['System'],
        responses: {
          '200': { description: 'Service and dependency status' },
          '503': { description: 'Database or Redis unavailable' },
        },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a customer, restaurant, or rider account',
        tags: ['Auth'],
        responses: {
          '201': { description: 'Account created with JWT token' },
          '409': { description: 'Email already exists' },
        },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive a JWT token',
        tags: ['Auth'],
        responses: {
          '200': { description: 'Login successful' },
          '401': { description: 'Invalid credentials' },
        },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an order (idempotent)',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/CreateOrderRequest' } },
          },
        },
        responses: {
          '201': { description: 'Order created (id, status, total)' },
          '409': { description: 'Idempotency-Key reused with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Order details' },
          '403': { description: 'Unauthorized for this order' },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order status via state machine',
        tags: ['Orders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/OrderStatusRequest' } },
          },
        },
        responses: {
          '200': { description: 'Status transitioned' },
          '409': { description: 'Illegal transition or unpaid order' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Live order tracking stream (Server-Sent Events)',
        tags: ['Tracking'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'Last-Event-ID', in: 'header', required: false, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'SSE stream (text/event-stream)' },
          '403': { description: 'Forbidden' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS coordinates into Redis GEO',
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/RiderLocationRequest' } },
          },
        },
        responses: {
          '200': { description: 'Location updated' },
          '403': { description: 'Customers/other riders forbidden' },
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active delivery offers for a rider',
        tags: ['Riders'],
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Pending offers',
            content: {
              'application/json': {
                example: { offers: [{ offer_id: 'uuid', order_id: 'uuid' }] },
              },
            },
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a delivery offer',
        tags: ['Dispatch'],
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and assignment created' },
          '409': { description: 'Offer expired, already assigned, or rider at capacity' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Process HMAC-SHA256 signed payment webhook',
        tags: ['Payments'],
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=hexsignature' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/PaymentWebhookRequest' } },
          },
        },
        responses: {
          '200': { description: 'Webhook processed' },
          '401': { description: 'Invalid signature or stale timestamp' },
          '409': { description: 'Replayed event ID' },
          '422': { description: 'Payment amount mismatch' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Ask AI customer support (grounded in live order tools)',
        tags: ['Support'],
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/SupportAskRequest' } },
          },
        },
        responses: {
          '200': { description: 'Grounded response with tool call trace and delay classification' },
        },
      },
    },
    '/api/dispatch/surge': {
      get: {
        summary: 'Get live surge metrics and effective dispatch radius',
        tags: ['Dispatch'],
        parameters: [
          { name: 'lat', in: 'query', required: false, schema: { type: 'number', example: 28.6139 } },
          { name: 'lng', in: 'query', required: false, schema: { type: 'number', example: 77.209 } },
        ],
        responses: {
          '200': { description: 'Demand/supply ratio, surge level, multiplier, and effective radius' },
        },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Create evaluation actors (enabled only when ENABLE_EVAL_ENDPOINTS=true)',
        tags: ['Evaluation'],
        requestBody: {
          required: true,
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/EvalActorsRequest' } },
          },
        },
        responses: {
          '201': { description: 'Created riders, restaurants, and customers with JWTs' },
          '404': { description: 'Evaluation endpoints disabled' },
        },
      },
    },
  },
};
