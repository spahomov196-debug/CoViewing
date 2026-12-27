/**
 * Данные вкладки: participantId и hostToken живут в sessionStorage.
 * sessionStorage выбран намеренно: две вкладки одного браузера — два разных участника,
 * а hostToken не уезжает в ссылку-приглашение и не переживает закрытие вкладки.
 */

const memory = new Map<string, string>();

function safeGet(key: string): string | null {
  try {
    const value = window.sessionStorage.getItem(key);
    if (value !== null) return value;
  } catch {
    // sessionStorage недоступен (приватный режим/песочница) — падаем в память вкладки.
  }
  return memory.get(key) ?? null;
}

function safeSet(key: string, value: string): void {
  memory.set(key, value);
  try {
    window.sessionStorage.setItem(key, value);
  } catch {
    // уже сохранено в память
  }
}

function safeRemove(key: string): void {
  memory.delete(key);
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

const participantKey = (roomId: string) => `coviewing:participant:${roomId}`;
const hostKey = (roomId: string) => `coviewing:host:${roomId}`;
const NICKNAME_KEY = 'coviewing:nickname';
const AD_SKIP_KEY = 'coviewing:adSkip';

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  return Array.from(bytes, (b) => alphabet[b & 63]).join('');
}

export const session = {
  participantId(roomId: string): string {
    const existing = safeGet(participantKey(roomId));
    if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
    const created = randomId();
    safeSet(participantKey(roomId), created);
    return created;
  },
  hostToken(roomId: string): string | undefined {
    return safeGet(hostKey(roomId)) ?? undefined;
  },
  setHostToken(roomId: string, token: string): void {
    safeSet(hostKey(roomId), token);
  },
  clearHostToken(roomId: string): void {
    safeRemove(hostKey(roomId));
  },
  nickname(): string {
    return safeGet(NICKNAME_KEY) ?? '';
  },
  setNickname(nickname: string): void {
    safeSet(NICKNAME_KEY, nickname);
  },
  /** Локальная настройка устройства: пропускать рекламу Rutube, когда плеер разрешает пропуск. */
  adSkipEnabled(): boolean {
    return safeGet(AD_SKIP_KEY) === '1';
  },
  setAdSkipEnabled(enabled: boolean): void {
    if (enabled) safeSet(AD_SKIP_KEY, '1');
    else safeRemove(AD_SKIP_KEY);
  },
};
