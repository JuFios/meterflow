import { createHmac } from 'crypto';

export function sign(secret: string, body: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function verify(secret: string, body: string, signature: string): boolean {
  return sign(secret, body) === signature;
}
