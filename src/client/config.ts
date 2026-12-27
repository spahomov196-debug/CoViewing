/**
 * Адреса развёртывания.
 *
 * Локально и при монолитном хостинге (npm start) API и WebSocket — на том же origin.
 * При раздельном хостинге (GitHub Pages для статики + внешний Node-сервер) задаются
 * VITE_API_BASE (например, https://coviewing-server.onrender.com) и VITE_WS_URL
 * (например, wss://coviewing-server.onrender.com/ws) на этапе сборки.
 */

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** import.meta.env доступен только в сборке Vite; в node-тестах его нет. */
function env(key: 'BASE_URL' | 'VITE_API_BASE' | 'VITE_WS_URL'): string {
  const values = (import.meta as ImportMeta & { env?: Record<string, unknown> }).env;
  const value = values?.[key];
  return typeof value === 'string' ? value : '';
}

/** Базовый путь приложения: '/' или '/<repo>/' (Vite BASE_URL). Всегда со следущим и ведущим слешем. */
export function basePath(): string {
  const raw = env('BASE_URL') || '/';
  const withLeading = raw.startsWith('/') ? raw : `/${raw}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

/** Префикс API без завершающего слэша; пустая строка — тот же origin. */
export function apiBase(): string {
  return trimTrailingSlash(env('VITE_API_BASE').trim());
}

export function apiUrl(path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${apiBase()}${suffix}`;
}

/**
 * Полный адрес WebSocket конкретной комнаты: VITE_WS_URL или тот же хост, что и страница.
 * ?room=<id> обязателен для Cloudflare Worker: по нему Worker выбирает Durable Object комнаты.
 * Node-сервер тот же query игнорирует (один хаб на все комнаты).
 */
export function wsUrl(location: Pick<Location, 'protocol' | 'host'>, roomId?: string): string {
  const explicit = env('VITE_WS_URL').trim();
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = explicit || `${scheme}//${location.host}/ws`;
  if (!roomId) return base;
  const url = new URL(base);
  url.searchParams.set('room', roomId);
  return url.toString();
}

/** Путь внутри приложения без базового префикса, например '/room/abc' или '/'. */
export function routePath(pathname: string): string {
  const base = basePath();
  let rest = pathname;
  if (rest.startsWith(base)) rest = rest.slice(base.length);
  else if (`${rest}/` === base) rest = '';
  return `/${rest.replace(/^\/+/, '')}`;
}

/** Ссылка-приглашение вида https://host/<base>/room/<id>. */
export function roomUrl(origin: string, roomId: string): string {
  return `${origin}${basePath()}room/${roomId}`;
}
