// API keys of the demo tenants created by seedDemo.
export { DEMO_KEYS } from '../../../src/seed';

// Encrypts webhook secrets in tests (32 bytes).
export const TEST_WEBHOOK_KEY = Buffer.from('test-only-webhook-secret-key-000');
