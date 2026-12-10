import { JsonLogger } from '../src/json-logger';
import { requestContext } from '../src/request-context';

type Written = { stream: 'stdout' | 'stderr'; record: Record<string, unknown>; line: string };

function capture(): { logger: JsonLogger; written: Written[] } {
  const written: Written[] = [];
  const logger = new JsonLogger((stream, line) => {
    written.push({ stream, record: JSON.parse(line) as Record<string, unknown>, line });
  });
  return { logger, written };
}

describe('JsonLogger', () => {
  it('writes one JSON line with time, level, context and message', () => {
    const { logger, written } = capture();

    logger.log('hello', 'Ctx');

    expect(written).toHaveLength(1);
    expect(written[0].stream).toBe('stdout');
    expect(written[0].record).toMatchObject({ level: 'info', context: 'Ctx', msg: 'hello' });
    expect(Number.isNaN(new Date(written[0].record.time as string).getTime())).toBe(false);
    expect(written[0].line).not.toContain('\n');
  });

  it('merges an object message into fields', () => {
    const { logger, written } = capture();

    logger.warn({ msg: 'm', deliveryId: 7 }, 'D');

    expect(written[0].record).toMatchObject({ level: 'warn', context: 'D', msg: 'm', deliveryId: 7 });
  });

  it('adds requestId and tenantId inside a request context', () => {
    const { logger, written } = capture();

    requestContext.run({ requestId: 'r1', tenantId: 't1' }, () => logger.log('inside'));
    logger.log('outside');

    expect(written[0].record).toMatchObject({ requestId: 'r1', tenantId: 't1' });
    expect(written[1].record).not.toHaveProperty('requestId');
    expect(written[1].record).not.toHaveProperty('tenantId');
  });

  it('writes errors with their stack to stderr', () => {
    const { logger, written } = capture();

    logger.error('boom', 'Error: boom\n    at x', 'Ctx');
    logger.error(new Error('x'));

    expect(written[0].stream).toBe('stderr');
    expect(written[0].record).toMatchObject({
      level: 'error',
      context: 'Ctx',
      msg: 'boom',
      stack: 'Error: boom\n    at x',
    });
    expect(written[1].stream).toBe('stderr');
    expect(written[1].record.msg).toBe('x');
    expect(String(written[1].record.stack)).toContain('Error: x');
  });

  it('masks API keys and webhook secrets anywhere in a record', () => {
    const { logger, written } = capture();
    const key = `mf_acacacacacac0001_${'ab12'.repeat(16)}`;
    const secret = `whsec_${'Ab3_-'.repeat(8)}Ab3`;

    logger.log(`key ${key} and ${secret}`, 'Ctx');
    logger.warn({ msg: 'nested', detail: { inner: [`x ${key}`, secret] } });

    for (const w of written) {
      expect(w.line).not.toContain(key);
      expect(w.line).not.toContain(secret);
      expect(w.line).toContain('[redacted]');
    }
  });

  it('never throws on values JSON cannot represent', () => {
    const { logger, written } = capture();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() => logger.log({ msg: 'odd', big: 10n, loop: circular })).not.toThrow();

    expect(written[0].record).toMatchObject({ msg: 'odd', big: '10', loop: '[unserializable]' });
  });
});
