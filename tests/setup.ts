process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'tomato-test-jwt-secret-key-min-16-chars';
process.env.PAYMENT_WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS = process.env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS || '300';
process.env.RIDER_OFFLINE_THRESHOLD_SECONDS = process.env.RIDER_OFFLINE_THRESHOLD_SECONDS || '60';
process.env.ENABLE_EVAL_ENDPOINTS = process.env.ENABLE_EVAL_ENDPOINTS || 'true';
process.env.AI_PROVIDER = 'fallback';
