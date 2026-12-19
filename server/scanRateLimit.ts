import { createHash } from 'node:crypto';
import { isIP } from 'node:net';

export const SCAN_RATE_WINDOW_MS = 10 * 60_000;
export const SCAN_RATE_LIMIT_PER_IP = 20;
export const SCAN_RATE_LIMIT_GLOBAL = 300;
const LOCAL_RATE_LIMIT = 20;
const REDIS_TIMEOUT_MS = 2500;

const memoryWindows = new Map<string, { startedAt: number; count: number }>();

export interface ScanRateLimitRequest {
  headers: Record<string, string | string[] | undefined>;
  /** Direct socket peer for local/dev middleware when no proxy headers exist. */
  remoteAddress?: string;
}

export type ScanRateLimitResult = 'allowed' | 'limited' | 'unavailable';

const RATE_LIMIT_SCRIPT = `
local ipCount = tonumber(redis.call('GET', KEYS[1]) or '0')
local globalCount = tonumber(redis.call('GET', KEYS[2]) or '0')
if ipCount >= tonumber(ARGV[1]) then return 0 end
if globalCount >= tonumber(ARGV[3]) then return -1 end
local nextIpCount = redis.call('INCR', KEYS[1])
if nextIpCount == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
local nextGlobalCount = redis.call('INCR', KEYS[2])
if nextGlobalCount == 1 then redis.call('PEXPIRE', KEYS[2], ARGV[2]) end
return 1
`;

function firstHeader(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

/** Use the rightmost address, which is appended by the trusted hosting proxy. */
export function getScanClientIp(
  headers: ScanRateLimitRequest['headers'],
  remoteAddress?: string,
): string | null {
  const forwardedFor = firstHeader(headers['x-forwarded-for']);
  const forwardedCandidates = forwardedFor.split(',').map((candidate) => candidate.trim()).filter(Boolean);
  const forwardedIp = forwardedCandidates.at(-1) ?? '';
  if (forwardedIp) return isIP(forwardedIp) ? forwardedIp : null;

  const realIp = firstHeader(headers['x-real-ip']).trim();
  if (realIp) return isIP(realIp) ? realIp : null;

  // Vite's local middleware is reached directly and usually has no proxy IP
  // headers. Trust the socket peer only when no proxy-supplied IP is present.
  const peer = remoteAddress?.trim() ?? '';
  return isIP(peer) ? peer : null;
}

function clientKey(ip: string): string {
  return createHash('sha256').update(ip).digest('hex');
}

function checkLocalWindow(key: string, now: number, limit: number): boolean {
  let entry = memoryWindows.get(key);
  if (!entry || now - entry.startedAt >= SCAN_RATE_WINDOW_MS) {
    if (memoryWindows.size >= 5000) {
      for (const [storedKey, value] of memoryWindows) {
        if (now - value.startedAt >= SCAN_RATE_WINDOW_MS) memoryWindows.delete(storedKey);
      }
      while (memoryWindows.size >= 5000) {
        const oldestKey = memoryWindows.keys().next().value;
        if (!oldestKey) break;
        memoryWindows.delete(oldestKey);
      }
    }
    entry = { startedAt: now, count: 0 };
    memoryWindows.set(key, entry);
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

async function checkDistributedLimit(
  ipHash: string,
  redisUrl: string,
  redisToken: string,
  fetcher: typeof fetch,
): Promise<ScanRateLimitResult> {
  let endpoint: URL;
  try {
    endpoint = new URL(redisUrl);
  } catch {
    return 'unavailable';
  }
  if (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.upstash.io')
    || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return 'unavailable';

  try {
    const response = await fetcher(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${redisToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([
        'EVAL',
        RATE_LIMIT_SCRIPT,
        '2',
        `calcios:scan:ip:${ipHash}`,
        'calcios:scan:global',
        String(SCAN_RATE_LIMIT_PER_IP),
        String(SCAN_RATE_WINDOW_MS),
        String(SCAN_RATE_LIMIT_GLOBAL),
      ]),
      signal: AbortSignal.timeout(REDIS_TIMEOUT_MS),
    });
    if (!response.ok) return 'unavailable';
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== 'object' || !('result' in payload)) return 'unavailable';
    const result = (payload as { result?: unknown }).result;
    if (result === 1) return 'allowed';
    if (result === 0 || result === -1) return 'limited';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export async function checkScanRateLimit(
  request: ScanRateLimitRequest,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
  now = Date.now(),
): Promise<ScanRateLimitResult> {
  const ip = getScanClientIp(request.headers, request.remoteAddress);
  if (!ip) return 'unavailable';
  const ipHash = clientKey(ip);
  const redisUrl = env.UPSTASH_REDIS_REST_URL?.trim();
  const redisToken = env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (redisUrl && redisToken) return checkDistributedLimit(ipHash, redisUrl, redisToken, fetcher);

  // Serverless instances do not share memory. Never serve the paid scanner from
  // Vercel until its shared, atomic rate limiter has been configured.
  if (env.VERCEL === '1') return 'unavailable';

  return checkLocalWindow(`ip:${ipHash}`, now, LOCAL_RATE_LIMIT)
    ? 'allowed'
    : 'limited';
}
