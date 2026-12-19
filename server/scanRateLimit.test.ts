import { describe, expect, it, vi } from 'vitest';
import {
  checkScanRateLimit,
  getScanClientIp,
  SCAN_RATE_LIMIT_GLOBAL,
  SCAN_RATE_LIMIT_PER_IP,
  SCAN_RATE_WINDOW_MS,
} from './scanRateLimit.js';

const redisEnv = {
  UPSTASH_REDIS_REST_URL: 'https://example.upstash.io',
  UPSTASH_REDIS_REST_TOKEN: 'test-token',
  VERCEL: '1',
};

function request(forwardedFor = '198.51.100.10') {
  return { headers: { 'x-forwarded-for': forwardedFor } };
}

describe('scanner distributed rate limiter', () => {
  it('uses the rightmost proxy-appended client address instead of a forged leftmost value', () => {
    expect(getScanClientIp({ 'x-forwarded-for': '203.0.113.99, 198.51.100.10' })).toBe('198.51.100.10');
  });

  it('enforces per-IP and global windows atomically through Upstash', async () => {
    let sentCommands: unknown[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      sentCommands = JSON.parse(String(init?.body)) as unknown[];
      return Response.json({ result: 1 });
    };

    expect(await checkScanRateLimit(request(), redisEnv, fetcher)).toBe('allowed');
    expect(sentCommands[0]).toBe('EVAL');
    expect(sentCommands[2]).toBe('2');
    expect(sentCommands).toContain(String(SCAN_RATE_LIMIT_PER_IP));
    expect(sentCommands).toContain(String(SCAN_RATE_LIMIT_GLOBAL));
    expect(sentCommands).toContain(String(SCAN_RATE_WINDOW_MS));
    expect(JSON.stringify(sentCommands)).not.toContain('198.51.100.10');
  });

  it('rejects a request when either shared limit has been reached', async () => {
    const fetcher: typeof fetch = async () => Response.json({ result: 0 });
    expect(await checkScanRateLimit(request(), redisEnv, fetcher)).toBe('limited');
  });

  it('fails closed on Redis errors or invalid Redis endpoints', async () => {
    const failingFetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('unavailable', { status: 503 }));
    expect(await checkScanRateLimit(request(), redisEnv, failingFetcher)).toBe('unavailable');
    expect(await checkScanRateLimit(request(), {
      ...redisEnv,
      UPSTASH_REDIS_REST_URL: 'http://127.0.0.1:6379',
    }, failingFetcher)).toBe('unavailable');
    expect(failingFetcher).toHaveBeenCalledTimes(1);
  });

  it('fails closed on Vercel when shared limiter credentials are missing', async () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(await checkScanRateLimit(request(), { VERCEL: '1' }, fetcher)).toBe('unavailable');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keeps a bounded local-development limit when not running in serverless production', async () => {
    const uniqueIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    for (let i = 0; i < 20; i++) {
      expect(await checkScanRateLimit(request(uniqueIp), {}, fetch, 1_000)).toBe('allowed');
    }
    expect(await checkScanRateLimit(request(uniqueIp), {}, fetch, 1_001)).toBe('limited');
  });

  it('uses the direct socket peer for local middleware and never trusts it over proxy headers', async () => {
    expect(getScanClientIp({}, '::ffff:127.0.0.1')).toBe('::ffff:127.0.0.1');
    expect(getScanClientIp({ 'x-forwarded-for': 'forged-value' }, '::ffff:127.0.0.1')).toBeNull();

    const uniqueIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    const localRequest = { headers: {}, remoteAddress: uniqueIp };
    for (let i = 0; i < 20; i++) {
      expect(await checkScanRateLimit(localRequest, {}, fetch, 2_000)).toBe('allowed');
    }
    expect(await checkScanRateLimit(localRequest, {}, fetch, 2_001)).toBe('limited');
  });
});
