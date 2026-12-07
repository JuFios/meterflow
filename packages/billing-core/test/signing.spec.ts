import crypto = require('crypto');
import { sign, verify } from '../src';

const SECRET = 'whsec_test';
const BODY = '{"id":"1","type":"invoice.finalized"}';

describe('webhook signature verification', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('compares signatures in constant time', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    expect(verify(SECRET, BODY, sign(SECRET, BODY))).toBe(true);
    expect(spy).toHaveBeenCalled();
  });

  it('rejects a signature made with another secret', () => {
    expect(verify(SECRET, BODY, sign('another', BODY))).toBe(false);
  });

  it('rejects a signature of another body', () => {
    expect(verify(SECRET, BODY, sign(SECRET, `${BODY} `))).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['too short', sign(SECRET, BODY).slice(0, 10)],
    ['too long', `${sign(SECRET, BODY)}00`],
    ['not hex', 'z'.repeat(64)],
    ['valid prefix followed by garbage', `${sign(SECRET, BODY).slice(0, 62)}zz`],
  ])('rejects a malformed signature without throwing: %s', (_name, signature) => {
    expect(verify(SECRET, BODY, signature)).toBe(false);
  });
});
