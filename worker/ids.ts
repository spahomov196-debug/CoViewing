/** URL-safe случайные идентификаторы для Workers (Web Crypto, без Node-API). */

const ROOM_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

/** 12 символов base64url (12 случайных байт, по одному символу на байт) — как в Node-сервере. */
export function randomRoomId(): string {
  return Array.from(randomBytes(12), (b) => ROOM_ID_ALPHABET[b & 63]).join('');
}

/** 43 символа base64url (43 × 6 = 258 бит) — такая же длина, как randomBytes(32).toString('base64url') в Node. */
export function randomHostToken(): string {
  return Array.from(randomBytes(43), (b) => TOKEN_ALPHABET[b & 63]).join('');
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}

/** SHA-256 в hex через Web Crypto (доступен и в Workers, и в Node 20+). */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

/** Сравнение хешей без раннего выхода по содержимому. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
