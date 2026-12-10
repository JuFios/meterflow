import { JsonLogger } from './json-logger';

/**
 * Handles a failed start of a process (`api`, `worker`): logs the cause and exits at once with status 1. A pool or
 * server opened before the failure would otherwise keep a process that serves nothing alive, and the orchestrator
 * would not restart it.
 */
export function exitOnFailedStart(
  processName: string,
  logger: Pick<JsonLogger, 'error'> = new JsonLogger(),
  exit: (code: number) => void = (code) => process.exit(code),
): (err: unknown) => void {
  return (err) => {
    const error = err instanceof Error ? err : new Error(String(err));
    logger.error(`${processName} failed to start: ${error.message}`, error.stack ?? '', processName);
    exit(1);
  };
}
