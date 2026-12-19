export const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';
export const DEFAULT_SERVER_VISION_MODEL = 'qwen/qwen3.8-27b';
export const DEFAULT_SERVER_VISION_FALLBACK_MODEL = 'meta-llama/llama-4-scout-17b-16e-instruct';
const MAX_REQUEST_BYTES = 4_000_000;

export interface ProxyResult {
  status: number;
  body: unknown;
  retryAfterSeconds?: number;
}

function getApiKeys(env: Record<string, string | undefined>): string[] {
  const keys: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const value = (env[`GROQ_API_KEY_${i}`] ?? env[`GROQ_API_KEY${i}`] ?? '').trim();
    if (value) keys.push(value);
  }
  for (const value of [env.GROQ_API_KEYS, env.GROQ_API_KEY]) {
    if (value?.trim()) keys.push(...value.split(',').map((key) => key.trim()).filter(Boolean));
  }
  return Array.from(new Set(keys));
}

function getModels(env: Record<string, string | undefined>): string[] {
  const primary = env.GROQ_MODEL?.trim() || DEFAULT_SERVER_VISION_MODEL;
  const configuredFallbacks = (env.GROQ_FALLBACK_MODELS ?? '')
    .split(',')
    .map((model) => model.trim())
    .filter((model) => /^[\w./-]{1,128}$/.test(model));
  return Array.from(new Set([
    primary,
    ...configuredFallbacks,
    DEFAULT_SERVER_VISION_FALLBACK_MODEL,
  ]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateVisionPayload(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value) || !Array.isArray(value.messages) || value.messages.length !== 2) return false;
  const [system, user] = value.messages;
  if (!isRecord(system) || system.role !== 'system' || typeof system.content !== 'string') return false;
  if (!isRecord(user) || user.role !== 'user' || !Array.isArray(user.content)) return false;
  if (JSON.stringify(value).length > MAX_REQUEST_BYTES) return false;

  const imagePart = user.content.find((part: unknown) => {
    if (!isRecord(part) || part.type !== 'image_url' || !isRecord(part.image_url)) return false;
    const url = part.image_url.url;
    return typeof url === 'string' && /^data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\r\n]+$/i.test(url);
  });
  return Boolean(imagePart);
}

function shouldFailover(status: number): boolean {
  return [401, 402, 403, 408, 429, 500, 502, 503, 504, 529].includes(status);
}

function parseUpstreamBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { error: { message: 'Vision provider returned an invalid response.' } };
  }
}

function getRetryAfterSeconds(response: Response, body: unknown): number | undefined {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(3600, Math.ceil(seconds));
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.min(3600, Math.max(1, Math.ceil((date - Date.now()) / 1000)));
  }

  if (!isRecord(body) || !isRecord(body.error) || typeof body.error.message !== 'string') return undefined;
  const message = body.error.message;
  const match = message.match(/try again in\s+(?:(\d+)m)?\s*(\d+(?:\.\d+)?)s/i);
  if (!match) return undefined;
  const seconds = Number(match[1] ?? 0) * 60 + Number(match[2]);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(3600, Math.ceil(seconds)) : undefined;
}

function rateLimitMessage(retryAfterSeconds?: number): string {
  if (retryAfterSeconds === undefined) {
    return 'Image scanning is temporarily busy. Please try again shortly.';
  }
  const minutes = Math.ceil(retryAfterSeconds / 60);
  return `Image scanning is temporarily busy. Please try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`;
}

/** Server-only Groq proxy. Never returns or logs API key values. */
export async function proxyVisionRequest(
  requestBody: unknown,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<ProxyResult> {
  if (!validateVisionPayload(requestBody)) {
    return { status: 400, body: { error: { message: 'Invalid image scan request.' } } };
  }

  const keys = getApiKeys(env);
  if (keys.length === 0) {
    return { status: 503, body: { error: { message: 'Scanner is not configured on the server.' } } };
  }

  const body = requestBody;
  const upstreamRequest: Record<string, unknown> = {
    messages: body.messages,
    temperature: typeof body.temperature === 'number' ? Math.min(1, Math.max(0, body.temperature)) : 0,
    max_completion_tokens: typeof body.max_completion_tokens === 'number'
      ? Math.min(1600, Math.max(1, Math.floor(body.max_completion_tokens)))
      : 1200,
  };
  if (isRecord(body.response_format) && body.response_format.type === 'json_object') {
    upstreamRequest.response_format = { type: 'json_object' };
  }
  if (body.reasoning_effort === 'none') upstreamRequest.reasoning_effort = 'none';

  const models = getModels(env);
  let lastStatus = 502;
  let lastBody: unknown = { error: { message: 'Vision service temporarily unavailable.' } };
  let retryAfterSeconds: number | undefined;
  let rateLimited = false;

  for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      let response: Response;
      try {
        response = await fetcher(GROQ_CHAT_COMPLETIONS_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${keys[keyIndex]}`,
          },
          body: JSON.stringify({ ...upstreamRequest, model: models[modelIndex] }),
          signal: AbortSignal.timeout(30_000),
        });
      } catch {
        lastStatus = 502;
        lastBody = { error: { message: 'Could not reach the vision provider.' } };
        continue;
      }

      let responseBody: unknown;
      try {
        responseBody = parseUpstreamBody(await response.text());
      } catch {
        lastStatus = 502;
        lastBody = { error: { message: 'Vision provider returned an incomplete response.' } };
        continue;
      }
      if (response.ok) return { status: 200, body: responseBody };

      // If the fallback model itself is unavailable, keep trying other configured models.
      if (modelIndex > 0 && [400, 404, 422].includes(response.status)) continue;

      lastStatus = response.status;
      lastBody = responseBody;
      if (response.status === 429) {
        rateLimited = true;
        retryAfterSeconds = getRetryAfterSeconds(response, responseBody) ?? retryAfterSeconds;
      }

      if (!shouldFailover(response.status)) {
        return { status: response.status, body: responseBody };
      }
    }
  }

  if (rateLimited) {
    return {
      status: 429,
      body: { error: { code: 'rate_limited', message: rateLimitMessage(retryAfterSeconds) } },
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }
  return { status: lastStatus, body: lastBody };
}
