import { proxyVisionRequest } from '../src/server/groqProxy.js';
import { checkScanRateLimit } from '../server/scanRateLimit.js';
import { isSameOriginRequest } from '../server/requestSecurity.js';

interface VercelRequestLike {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

interface VercelResponseLike {
  setHeader(name: string, value: string): void;
  status(code: number): VercelResponseLike;
  json(body: unknown): VercelResponseLike;
}

export const config = {
  api: {
    bodyParser: { sizeLimit: '4mb' },
  },
};

function headerValue(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value[0] ?? '' : value ?? '';
}

export default async function handler(req: VercelRequestLike, res: VercelResponseLike): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ error: { message: 'Method not allowed.' } });
    return;
  }

  const origin = headerValue(req.headers.origin);
  const requestHost = headerValue(req.headers['x-forwarded-host']) || headerValue(req.headers.host);
  const requestProtocol = headerValue(req.headers['x-forwarded-proto']);
  if (!isSameOriginRequest(origin, requestHost, requestProtocol)) {
    res.status(403).json({ error: { message: 'Cross-origin scanner requests are not allowed.' } });
    return;
  }

  const rateLimit = await checkScanRateLimit(req, process.env);
  if (rateLimit === 'limited') {
    res.setHeader('Retry-After', '600');
    res.status(429).json({ error: { message: 'Too many scan requests. Try again in a few minutes.' } });
    return;
  }
  if (rateLimit === 'unavailable') {
    res.status(503).json({ error: { message: 'Scanner is temporarily unavailable.' } });
    return;
  }

  const result = await proxyVisionRequest(req.body, process.env);
  if (result.retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(result.retryAfterSeconds));
  }
  res.status(result.status).json(result.body);
}
