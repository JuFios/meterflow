import { randomBytes } from 'crypto';
import { loadWebhookSecretKey } from '../src/config';

describe('loadWebhookSecretKey', () => {
  it('decodes a base64 key of 32 bytes', () => {
    const raw = randomBytes(32);
    const key = loadWebhookSecretKey({ WEBHOOK_SECRET_KEY: raw.toString('base64') });
    expect(key).toHaveLength(32);
    expect(key.equals(raw)).toBe(true);
  });

  const bad: Array<[string, string | undefined]> = [
    ['missing', undefined],
    ['empty', ''],
    ['not base64', 'not base64!'],
    ['31 bytes', randomBytes(31).toString('base64')],
    ['33 bytes', randomBytes(33).toString('base64')],
  ];
  it.each(bad)('rejects a key that is %s without echoing it', (_name, value) => {
    let message = '';
    try {
      loadWebhookSecretKey({ WEBHOOK_SECRET_KEY: value });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('WEBHOOK_SECRET_KEY');
    if (value) expect(message).not.toContain(value);
  });
});
