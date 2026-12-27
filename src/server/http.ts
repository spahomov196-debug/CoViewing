import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RoomStore } from './rooms';
import { proxyRutubeSearch } from '../shared/rutubeSearchProxy';

export type HttpOptions = {
  store: RoomStore;
  /** Каталог собранного клиента (dist). Если отсутствует — отдаётся заглушка. */
  staticDir?: string;
  corsOrigin?: string;
  /** Дополнительные origin'ы, которым разрешены кросс-доменные запросы к /api (например, GitHub Pages). */
  corsOrigins?: string[];
};

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const MAX_BODY_BYTES = 8 * 1024;

function defaultStaticDir(): string {
  // src/server/http.ts или dist/server/... — оба варианта указывают на <root>/dist.
  const here = fileURLToPath(new URL('.', import.meta.url));
  return resolve(here, '..', '..', 'dist');
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(text);
}

function sendText(res: ServerResponse, status: number, text: string, contentType: string): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolveBody) => {
    let size = 0;
    const chunks: Buffer[] = [];
    let aborted = false;
    req.on('data', (chunk: Buffer) => {
      if (aborted) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        resolveBody(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!aborted) resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', () => resolveBody(null));
  });
}

/** Безопасно резолвит путь внутри staticDir; выход за пределы каталога запрещён. */
function resolveStatic(staticDir: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const root = resolve(staticDir);
  const candidate = resolve(root, normalize(decoded).replace(/^([/\\])+/, ''));
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  return candidate;
}

export function createHttpServer(options: HttpOptions): Server {
  const { store } = options;
  const staticDir = options.staticDir ?? defaultStaticDir();
  const allowedOrigins = new Set<string>([options.corsOrigin, ...(options.corsOrigins ?? [])].filter((o): o is string => typeof o === 'string' && o.length > 0));

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      console.error('[http] handler error', error);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendJson(res, 400, { error: 'bad_request' });
      return;
    }

    const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const corsOrigin = allowedOrigins.has(requestOrigin) ? requestOrigin : '';
    if (method === 'OPTIONS') {
      const preflight: Record<string, string> = { Vary: 'Origin' };
      if (corsOrigin) {
        preflight['Access-Control-Allow-Origin'] = corsOrigin;
        preflight['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        preflight['Access-Control-Allow-Headers'] = 'Content-Type';
        preflight['Access-Control-Max-Age'] = '600';
      }
      res.writeHead(corsOrigin ? 204 : 403, preflight);
      res.end();
      return;
    }
    const extra: Record<string, string> = corsOrigin ? { 'Access-Control-Allow-Origin': corsOrigin, Vary: 'Origin' } : { Vary: 'Origin' };

    if (url.pathname === '/api/health' && method === 'GET') {
      sendJson(res, 200, { ok: true, rooms: store.size, protocol: 1 }, extra);
      return;
    }

    if (url.pathname === '/api/rooms' && method === 'POST') {
      const body = await readBody(req);
      if (body === null) {
        sendJson(res, 413, { error: 'payload_too_large' }, extra);
        return;
      }
      if (body.trim().length > 0) {
        try {
          JSON.parse(body);
        } catch {
          sendJson(res, 400, { error: 'bad_json' }, extra);
          return;
        }
      }
      const created = store.createRoom();
      if (!created) {
        sendJson(res, 503, { error: 'too_many_rooms' }, extra);
        return;
      }
      sendJson(res, 201, { roomId: created.roomId, hostToken: created.hostToken, inviteUrl: `/room/${created.roomId}` }, extra);
      return;
    }

    if (url.pathname === '/api/rutube/search' && method === 'GET') {
      // Поиск видео Rutube: публичный API Rutube не отдаёт CORS, поэтому браузер ходит через нас.
      const result = await proxyRutubeSearch(url.searchParams);
      if (!result.ok) {
        sendJson(res, result.status, { error: result.error }, extra);
        return;
      }
      sendJson(res, 200, result.body, {
        ...extra,
        'Cache-Control': `public, max-age=${result.cacheSeconds}, s-maxage=${result.cacheSeconds}`,
      });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'not_found' }, extra);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method_not_allowed' }, extra);
      return;
    }

    const indexFile = join(staticDir, 'index.html');
    if (!existsSync(indexFile)) {
      sendText(res, 200, '<!doctype html><meta charset="utf-8"><title>CoViewing</title><h1>CoViewing API</h1><p>Клиент не собран: выполните <code>npm run build</code> или откройте Vite dev-сервер.</p>', 'text/html; charset=utf-8');
      return;
    }

    // /assets/* — только реальные файлы; всё остальное (SPA-маршруты) отдаёт index.html.
    const filePath = resolveStatic(staticDir, url.pathname);
    if (filePath && filePath !== resolve(staticDir) && existsSync(filePath) && statSync(filePath).isFile()) {
      const ext = extname(filePath).toLowerCase();
      const data = readFileSync(filePath);
      const immutable = url.pathname.startsWith('/assets/');
      res.writeHead(200, {
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : data);
      return;
    }
    if (url.pathname.startsWith('/assets/')) {
      sendText(res, 404, 'Not found', 'text/plain; charset=utf-8');
      return;
    }
    const html = readFileSync(indexFile);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': html.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(method === 'HEAD' ? undefined : html);
  }

  return server;
}
