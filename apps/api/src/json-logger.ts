import type { LoggerService } from '@nestjs/common';
import { currentContext } from './request-context';

type Level = 'info' | 'error' | 'warn' | 'debug' | 'verbose' | 'fatal';
type Write = (stream: 'stdout' | 'stderr', line: string) => void;

const defaultWrite: Write = (stream, line) => {
  (stream === 'stderr' ? process.stderr : process.stdout).write(`${line}\n`);
};

const API_KEY = /mf_[0-9a-f]{16}_[0-9a-f]{64}/g;
const WEBHOOK_SECRET = /whsec_[A-Za-z0-9_-]{20,}/g;

function mask(text: string): string {
  return text.replace(API_KEY, '[redacted]').replace(WEBHOOK_SECRET, '[redacted]');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Copies a value into plain JSON-safe data: masks every string, turns bigint into text, survives cycles. */
function sanitize(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return mask(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) throw new Error('circular');
  seen.add(value);
  try {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (value instanceof Error) {
      return { name: value.name, message: mask(value.message), stack: mask(value.stack ?? '') };
    }
    if (Array.isArray(value)) return value.map((item) => sanitize(item, seen) ?? null);
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      const clean = sanitize(inner, seen);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function safeField(value: unknown): unknown {
  try {
    return sanitize(value, new WeakSet());
  } catch {
    return '[unserializable]';
  }
}

/** One JSON object per line; lines written during an HTTP request carry its request id and tenant. */
export class JsonLogger implements LoggerService {
  constructor(private readonly write: Write = defaultWrite) {}

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('info', message, optionalParams, false);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('error', message, optionalParams, true);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('warn', message, optionalParams, false);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('debug', message, optionalParams, false);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('verbose', message, optionalParams, false);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.emit('fatal', message, optionalParams, true);
  }

  private emit(level: Level, message: unknown, params: unknown[], withStack: boolean): void {
    let line: string;
    try {
      line = JSON.stringify(this.record(level, message, params, withStack));
    } catch {
      line = JSON.stringify({ time: new Date().toISOString(), level, msg: '[unserializable]' });
    }
    this.write(level === 'error' || level === 'fatal' ? 'stderr' : 'stdout', line);
  }

  private record(level: Level, message: unknown, params: unknown[], withStack: boolean): Record<string, unknown> {
    // Same convention as Nest's console logger: a trailing string is the context, and for errors a string
    // before it is the stack.
    const rest = [...params];
    let context: string | undefined;
    if (typeof rest[rest.length - 1] === 'string') context = rest.pop() as string;
    let stack: string | undefined;
    if (withStack && typeof rest[rest.length - 1] === 'string') stack = rest.pop() as string;

    let msg: string;
    let fields: Record<string, unknown> = {};
    if (message instanceof Error) {
      msg = message.message;
      stack = message.stack ?? stack;
    } else if (isPlainObject(message)) {
      const { msg: own, ...others } = message;
      msg = typeof own === 'string' ? own : '';
      fields = others;
    } else {
      msg = String(message);
    }

    const ctx = currentContext();
    const record: Record<string, unknown> = { time: new Date().toISOString(), level };
    if (context !== undefined) record.context = mask(context);
    record.msg = mask(msg);
    for (const [key, value] of Object.entries(fields)) {
      const clean = safeField(value);
      if (clean !== undefined) record[key] = clean;
    }
    if (stack !== undefined) record.stack = mask(stack);
    if (record.requestId === undefined && ctx?.requestId !== undefined) record.requestId = ctx.requestId;
    if (record.tenantId === undefined && ctx?.tenantId !== undefined) record.tenantId = ctx.tenantId;
    return record;
  }
}
