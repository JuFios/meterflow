import { exitOnFailedStart } from '../src/start-failure';

describe('exitOnFailedStart', () => {
  it('logs why the process could not start and exits with status 1', () => {
    const lines: unknown[][] = [];
    const exits: number[] = [];
    const error = new Error('WORKER_METRICS_PORT 9464: cannot listen');

    exitOnFailedStart('worker', { error: (...args: unknown[]) => lines.push(args) }, (code) => exits.push(code))(error);

    expect(lines).toEqual([['worker failed to start: WORKER_METRICS_PORT 9464: cannot listen', error.stack, 'worker']]);
    expect(exits).toEqual([1]);
  });

  it('also handles a rejection that is not an Error', () => {
    const lines: unknown[][] = [];
    const exits: number[] = [];

    exitOnFailedStart('api', { error: (...args: unknown[]) => lines.push(args) }, (code) => exits.push(code))('boom');

    expect(lines[0][0]).toBe('api failed to start: boom');
    expect(exits).toEqual([1]);
  });
});
