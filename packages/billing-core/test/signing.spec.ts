import crypto = require('crypto');
import { SIGNATURE_TOLERANCE_SECONDS, sign, signWebhook, verify, verifyWebhook } from '../src';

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

describe('timestamped webhook signatures', () => {
  const T = 1_796_000_000;
  const OLD = 'whsec_old';
  const NEW = 'whsec_new';

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('signs the timestamp and the body and verifies its own header', () => {
    const header = signWebhook(BODY, [SECRET], T);
    expect(header).toMatch(/^t=1796000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhook(header, BODY, [SECRET], T)).toEqual({ ok: true });
  });

  it('carries one signature per secret during a rotation, and either secret verifies it', () => {
    const header = signWebhook(BODY, [NEW, OLD], T);
    expect(header.split(',')).toHaveLength(3);
    expect(verifyWebhook(header, BODY, [OLD], T)).toEqual({ ok: true });
    expect(verifyWebhook(header, BODY, [NEW], T)).toEqual({ ok: true });
    expect(verifyWebhook(header, BODY, ['whsec_other'], T)).toEqual({ ok: false, reason: 'no_match' });
  });

  it(`accepts a timestamp up to ${SIGNATURE_TOLERANCE_SECONDS} s away in either direction and rejects a replay after that`, () => {
    const header = signWebhook(BODY, [SECRET], T);
    expect(verifyWebhook(header, BODY, [SECRET], T + 300)).toEqual({ ok: true });
    expect(verifyWebhook(header, BODY, [SECRET], T - 300)).toEqual({ ok: true });
    expect(verifyWebhook(header, BODY, [SECRET], T + 301)).toEqual({ ok: false, reason: 'outside_tolerance' });
    expect(verifyWebhook(header, BODY, [SECRET], T - 301)).toEqual({ ok: false, reason: 'outside_tolerance' });
  });

  it('rejects a changed body or a changed timestamp', () => {
    const header = signWebhook(BODY, [SECRET], T);
    expect(verifyWebhook(header, `${BODY} `, [SECRET], T)).toEqual({ ok: false, reason: 'no_match' });
    const moved = header.replace(`t=${T}`, `t=${T + 1}`);
    expect(verifyWebhook(moved, BODY, [SECRET], T)).toEqual({ ok: false, reason: 'no_match' });
  });

  it.each([
    ['empty', ''],
    ['no timestamp', `v1=${'a'.repeat(64)}`],
    ['timestamp not a number', `t=abc,v1=${'a'.repeat(64)}`],
    ['no signature', `t=${T}`],
    ['two timestamps', `t=${T},t=${T},v1=${'a'.repeat(64)}`],
    ['part without a key', `t=${T},=x,v1=${'a'.repeat(64)}`],
    ['part without =', `t=${T},v1`],
  ])('reports a malformed header without throwing: %s', (_name, header) => {
    expect(verifyWebhook(header, BODY, [SECRET], T)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('ignores unknown schemes and signatures that are not hex', () => {
    const good = signWebhook(BODY, [SECRET], T).split(',')[1];
    expect(verifyWebhook(`t=${T},v0=zz,v1=not-hex,${good}`, BODY, [SECRET], T)).toEqual({ ok: true });
  });

  it('compares the signatures in constant time', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    verifyWebhook(signWebhook(BODY, [SECRET], T), BODY, [SECRET], T);
    expect(spy).toHaveBeenCalled();
  });

  it('refuses to sign or verify without a secret, or with a time that is not whole seconds', () => {
    expect(() => signWebhook(BODY, [], T)).toThrow(RangeError);
    expect(() => verifyWebhook(`t=${T}`, BODY, [], T)).toThrow(RangeError);
    expect(() => signWebhook(BODY, [SECRET, ''], T)).toThrow(RangeError);
    expect(() => verifyWebhook(`t=${T}`, BODY, [''], T)).toThrow(RangeError);
    expect(() => signWebhook(BODY, [SECRET], 1.5)).toThrow(RangeError);
    expect(() => verifyWebhook(`t=${T}`, BODY, [SECRET], -1)).toThrow(RangeError);
  });
});
