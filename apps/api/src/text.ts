/**
 * True for a string of min..max UTF-16 code units that contains no control characters (U+0000-U+001F and
 * U+007F-U+009F).
 */
export function isPrintableText(value: unknown, min: number, max: number): value is string {
  if (typeof value !== 'string' || value.length < min || value.length > max) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}
