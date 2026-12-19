import { describe, expect, it } from 'vitest';
import { isSameOriginRequest } from './requestSecurity.js';

describe('same-origin scanner request guard', () => {
  it('allows same-origin requests and requests without browser Origin headers', () => {
    expect(isSameOriginRequest('https://calc.example', 'calc.example', 'https')).toBe(true);
    expect(isSameOriginRequest(undefined, 'calc.example')).toBe(true);
  });

  it('rejects cross-origin, malformed, protocol-mismatched, and hostless browser requests', () => {
    expect(isSameOriginRequest('https://attacker.example', 'calc.example', 'https')).toBe(false);
    expect(isSameOriginRequest('http://calc.example', 'calc.example', 'https')).toBe(false);
    expect(isSameOriginRequest('not a URL', 'calc.example', 'https')).toBe(false);
    expect(isSameOriginRequest('https://calc.example', undefined, 'https')).toBe(false);
    expect(isSameOriginRequest('https://calc.example', 'calc.example')).toBe(false);
  });

  it('uses the first trusted forwarded host and protocol when proxy chains are present', () => {
    expect(isSameOriginRequest(
      'https://preview.example',
      'preview.example, internal.example',
      'https, http',
    )).toBe(true);
  });
});
