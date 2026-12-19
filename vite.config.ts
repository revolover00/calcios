import { loadEnv, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { proxyVisionRequest } from './src/server/groqProxy';
import { checkScanRateLimit } from './server/scanRateLimit';
import { isSameOriginRequest } from './server/requestSecurity';

function computeFnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = ((hash * 0x0103) ^ (hash >>> 11)) >>> 0;
  }
  const rawHex = (hash >>> 0).toString(16);
  return ('00000000' + rawHex).slice(-8);
}

function calciosOfflineSwPlugin(): Plugin {
  return {
    name: 'calcios-offline-sw',
    apply: 'build',
    generateBundle(_options, bundle) {
      const emittedFiles = Object.keys(bundle)
        .filter((fileName) => fileName.slice(-4) !== '.map' && fileName !== 'sw.js')
        .sort();
      const precacheList = [
        './',
        './index.html',
        './manifest.webmanifest',
        './icon.svg',
        ...emittedFiles.map((f) => `./${f}`),
      ];
      const versionHash = computeFnv1aHex(emittedFiles.join('|'));
      const cacheName = `calcios-shell-${versionHash}`;

      const swSource = `const CACHE_NAME = ${JSON.stringify(cacheName)};
const PRECACHE_PATHS = ${JSON.stringify(precacheList)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const scope = self.registration.scope;
      try {
        await Promise.all(
          PRECACHE_PATHS.map(async (relPath) => {
            const url = new URL(relPath, scope).toString();
            const res = await fetch(url, { cache: 'reload' });
            if (!res.ok) throw new Error('Precache failed: ' + url);
            await cache.put(url, res);
          })
        );
      } catch (error) {
        // Do not activate a partial offline shell or evict a previous working cache.
        await caches.delete(CACHE_NAME);
        throw error;
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith('calcios-shell-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  const scope = self.registration.scope;
  if (!url.href.startsWith(scope)) return;

  const accept = req.headers.get('accept') || '';
  const isNavigation = req.mode === 'navigate' || accept.includes('text/html');

  if (isNavigation) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const indexUrl = new URL('./index.html', scope).toString();
        const rootUrl = new URL('./', scope).toString();

        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3500);
          const netRes = await fetch(req, { signal: controller.signal });
          clearTimeout(timer);

          if (netRes && netRes.ok) {
            const text = await netRes.clone().text();
            if (text.includes('id="root"')) {
              await cache.put(indexUrl, netRes.clone());
              return netRes;
            }
          }
        } catch {
          // Network offline, tab woke up without radio, or preview host asleep
        }

        const cached =
          (await cache.match(req, { ignoreSearch: true })) ||
          (await cache.match(indexUrl)) ||
          (await cache.match(rootUrl));
        if (cached) return cached;

        return fetch(req);
      })()
    );
    return;
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req, { ignoreSearch: true });
      if (cached) return cached;

      try {
        const netRes = await fetch(req);
        if (netRes && netRes.ok) {
          await cache.put(req, netRes.clone());
        }
        return netRes;
      } catch {
        const fallback = await caches.match(req, { ignoreSearch: true });
        if (fallback) return fallback;
        throw new Error('Offline asset unavailable');
      }
    })()
  );
});
`;

      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: swSource,
      });
    },
  };
}

function createVisionApiMiddleware(env: Record<string, string | undefined>) {
  return async (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, next: () => void) => {
    if (req.method !== 'POST') {
      res.statusCode = 405;
      res.setHeader('Allow', 'POST');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'Method not allowed.' } }));
      return;
    }

    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    const forwardedHost = Array.isArray(req.headers['x-forwarded-host'])
      ? req.headers['x-forwarded-host'][0]
      : req.headers['x-forwarded-host'];
    const host = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    const forwardedProto = Array.isArray(req.headers['x-forwarded-proto'])
      ? req.headers['x-forwarded-proto'][0]
      : req.headers['x-forwarded-proto'];
    const isTlsSocket = Boolean((req.socket as import('node:tls').TLSSocket).encrypted);
    const protocol = forwardedProto || (isTlsSocket ? 'https' : 'http');
    if (!isSameOriginRequest(origin, forwardedHost || host, protocol)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'Cross-origin scanner requests are not allowed.' } }));
      return;
    }

    const rateLimit = await checkScanRateLimit(
      { headers: req.headers, remoteAddress: req.socket.remoteAddress },
      env,
    );
    if (rateLimit === 'limited') {
      res.statusCode = 429;
      res.setHeader('Retry-After', '600');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'Too many scan requests. Try again in a few minutes.' } }));
      return;
    }
    if (rateLimit === 'unavailable') {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'Scanner is temporarily unavailable.' } }));
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += data.length;
      if (size > 4_000_000) {
        tooLarge = true;
        return;
      }
      chunks.push(data);
    });
    req.on('error', next);
    req.on('end', () => {
      if (tooLarge) {
        res.statusCode = 413;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Image is too large for scanning.' } }));
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } catch {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Invalid scan request.' } }));
        return;
      }
      void proxyVisionRequest(body, env).then((result) => {
        res.statusCode = result.status;
        res.setHeader('Content-Type', 'application/json');
        if (result.retryAfterSeconds !== undefined) {
          res.setHeader('Retry-After', String(result.retryAfterSeconds));
        }
        res.end(JSON.stringify(result.body));
      }).catch(() => {
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Vision service temporarily unavailable.' } }));
      });
    });
  };
}

function visionApiPlugin(env: Record<string, string | undefined>): Plugin {
  const middleware = createVisionApiMiddleware(env);
  return {
    name: 'calcios-vision-api',
    configureServer(server) {
      server.middlewares.use('/api/scan-math', middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use('/api/scan-math', middleware);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const modelName = (env.VITE_GROQ_MODEL ?? env.GROQ_MODEL ?? '').trim();

  return {
    base: './',
    plugins: [react(), calciosOfflineSwPlugin(), visionApiPlugin(env)],
    define: {
      __CALCIOS_GROQ_MODEL__: JSON.stringify(modelName),
    },
    server: { host: '0.0.0.0', allowedHosts: ['.e2b.app', 'localhost'] },
    preview: { host: '0.0.0.0', allowedHosts: ['.e2b.app', 'localhost'] },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
              return 'react-vendor';
            }
            if (/[\\/]node_modules[\\/]decimal\\.js[\\/]/.test(id)) {
              return 'decimal-vendor';
            }
            return undefined;
          },
        },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test-setup.ts'],
      include: ['src/**/*.test.{ts,tsx}', 'server/**/*.test.ts'],
      restoreMocks: true,
    },
  };
});
