import { isPrintableText } from '../src/text';

describe('isPrintableText', () => {
  it('accepts lengths on both boundaries and rejects outside them', () => {
    expect(isPrintableText('', 0, 3)).toBe(true);
    expect(isPrintableText('abc', 0, 3)).toBe(true);
    expect(isPrintableText('abcd', 0, 3)).toBe(false);
    expect(isPrintableText('', 1, 3)).toBe(false);
    expect(isPrintableText('a', 1, 3)).toBe(true);
  });

  it('counts length in JavaScript code units', () => {
    expect(isPrintableText('\u{1F600}', 1, 2)).toBe(true);
    expect(isPrintableText('\u{1F600}', 1, 1)).toBe(false);
  });

  it('rejects every control character: C0, DEL and C1', () => {
    for (let code = 0; code <= 0x1f; code++) {
      expect(isPrintableText(`a${String.fromCharCode(code)}b`, 0, 10)).toBe(false);
    }
    for (let code = 0x7f; code <= 0x9f; code++) {
      expect(isPrintableText(`a${String.fromCharCode(code)}b`, 0, 10)).toBe(false);
    }
  });

  it('accepts the characters next to the control ranges, markup and non-ASCII text', () => {
    expect(isPrintableText(' ~', 0, 10)).toBe(true);
    expect(isPrintableText('\u00a0 é Ж', 0, 10)).toBe(true);
    expect(isPrintableText('<img src=x onerror=alert(1)>', 0, 100)).toBe(true);
  });

  it('rejects values that are not strings', () => {
    for (const value of [undefined, null, 123, true, {}, [], ['a']]) {
      expect(isPrintableText(value, 0, 10)).toBe(false);
    }
  });
});
