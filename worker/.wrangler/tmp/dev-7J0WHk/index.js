var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// ../src/shared/protocol.ts
var PROTOCOL_VERSION = 1;
var RUTUBE_ORIGIN = "https://rutube.ru";
var RUTUBE_EMBED_BASE = `${RUTUBE_ORIGIN}/play/embed/`;
var NICKNAME_MAX = 24;
var MAX_MESSAGE_CHARS = 4096;
var MAX_POSITION_SECONDS = 24 * 60 * 60;
var ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{12}$/;
var PARTICIPANT_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
function fail(code, message) {
  return { ok: false, code, message };
}
__name(fail, "fail");
function normalizeNickname(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length === 0 || cleaned.length > NICKNAME_MAX) return null;
  return cleaned;
}
__name(normalizeNickname, "normalizeNickname");
function sanitizePosition(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.min(MAX_POSITION_SECONDS, Math.max(0, raw));
}
__name(sanitizePosition, "sanitizePosition");
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
__name(isRecord, "isRecord");
function parseClientMessage(input) {
  if (!isRecord(input)) return fail("bad_message", "\u0421\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435 \u0434\u043E\u043B\u0436\u043D\u043E \u0431\u044B\u0442\u044C JSON-\u043E\u0431\u044A\u0435\u043A\u0442\u043E\u043C");
  const type = input.type;
  if (typeof type !== "string") return fail("bad_message", "\u041D\u0435 \u0443\u043A\u0430\u0437\u0430\u043D \u0442\u0438\u043F \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u044F");
  switch (type) {
    case "room:join": {
      const { roomId, participantId, nickname, hostToken } = input;
      if (typeof roomId !== "string" || !ROOM_ID_PATTERN.test(roomId)) return fail("room_not_found", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u044B\u0439 ID \u043A\u043E\u043C\u043D\u0430\u0442\u044B");
      if (typeof participantId !== "string" || !PARTICIPANT_ID_PATTERN.test(participantId)) return fail("bad_message", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u044B\u0439 \u0438\u0434\u0435\u043D\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u043E\u0440 \u0443\u0447\u0430\u0441\u0442\u043D\u0438\u043A\u0430");
      if (normalizeNickname(nickname) === null) return fail("bad_nickname", `\u041D\u0438\u043A \u2014 \u043E\u0442 1 \u0434\u043E ${NICKNAME_MAX} \u0441\u0438\u043C\u0432\u043E\u043B\u043E\u0432`);
      if (hostToken !== void 0 && hostToken !== null && typeof hostToken !== "string") return fail("bad_message", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u044B\u0439 \u0442\u043E\u043A\u0435\u043D \u0445\u043E\u0441\u0442\u0430");
      let token;
      if (typeof hostToken === "string" && hostToken.length > 0) {
        if (hostToken.length > 256) return fail("bad_message", "\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0434\u043B\u0438\u043D\u043D\u044B\u0439 \u0442\u043E\u043A\u0435\u043D \u0445\u043E\u0441\u0442\u0430");
        token = hostToken;
      }
      const message = {
        type: "room:join",
        roomId,
        participantId,
        nickname: normalizeNickname(nickname)
      };
      if (token !== void 0) message.hostToken = token;
      return { ok: true, value: message };
    }
    case "source:set": {
      if (typeof input.url !== "string" || input.url.length > 2048) return fail("invalid_source", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u0430\u044F \u0441\u0441\u044B\u043B\u043A\u0430");
      return { ok: true, value: { type: "source:set", url: input.url } };
    }
    case "playback:intent": {
      const action = input.action;
      if (action !== "play" && action !== "pause" && action !== "seek") return fail("bad_message", "\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u043E\u0435 \u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0435 \u0432\u043E\u0441\u043F\u0440\u043E\u0438\u0437\u0432\u0435\u0434\u0435\u043D\u0438\u044F");
      const position = sanitizePosition(input.position);
      if (position === null) return fail("bad_message", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u0430\u044F \u043F\u043E\u0437\u0438\u0446\u0438\u044F");
      return { ok: true, value: { type: "playback:intent", action, position } };
    }
    case "sync:request":
      return { ok: true, value: { type: "sync:request" } };
    case "sync:force": {
      const position = sanitizePosition(input.position);
      if (position === null) return fail("bad_message", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u0430\u044F \u043F\u043E\u0437\u0438\u0446\u0438\u044F");
      if (typeof input.playing !== "boolean") return fail("bad_message", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u044B\u0439 \u0441\u0442\u0430\u0442\u0443\u0441 \u0432\u043E\u0441\u043F\u0440\u043E\u0438\u0437\u0432\u0435\u0434\u0435\u043D\u0438\u044F");
      return { ok: true, value: { type: "sync:force", position, playing: input.playing } };
    }
    case "ping": {
      const t0 = input.t0;
      if (typeof t0 !== "number" || !Number.isFinite(t0)) return fail("bad_message", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u0430\u044F \u043C\u0435\u0442\u043A\u0430 \u0432\u0440\u0435\u043C\u0435\u043D\u0438");
      return { ok: true, value: { type: "ping", t0 } };
    }
    default:
      return fail("bad_message", `\u041D\u0435\u0438\u0437\u0432\u0435\u0441\u0442\u043D\u044B\u0439 \u0442\u0438\u043F \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u044F: ${type.slice(0, 40)}`);
  }
}
__name(parseClientMessage, "parseClientMessage");

// ids.ts
var ROOM_ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
var TOKEN_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}
__name(randomBytes, "randomBytes");
function randomRoomId() {
  return Array.from(randomBytes(12), (b) => ROOM_ID_ALPHABET[b & 63]).join("");
}
__name(randomRoomId, "randomRoomId");
function randomHostToken() {
  return Array.from(randomBytes(43), (b) => TOKEN_ALPHABET[b & 63]).join("");
}
__name(randomHostToken, "randomHostToken");
function toHex(bytes) {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}
__name(toHex, "toHex");
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}
__name(sha256Hex, "sha256Hex");
function timingSafeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
__name(timingSafeEqualHex, "timingSafeEqualHex");

// room-do.ts
import { DurableObject } from "cloudflare:workers";

// ../src/shared/rutube.ts
var RUTUBE_HOSTS = /* @__PURE__ */ new Set(["rutube.ru", "www.rutube.ru"]);
var VIDEO_ID_PATTERN = /^[0-9a-fA-F]{32}$/;
var MAX_URL_LENGTH = 2048;
function reject(error) {
  return { ok: false, error };
}
__name(reject, "reject");
function parseRutubeUrl(raw) {
  if (typeof raw !== "string") return reject("\u0421\u0441\u044B\u043B\u043A\u0430 \u0434\u043E\u043B\u0436\u043D\u0430 \u0431\u044B\u0442\u044C \u0441\u0442\u0440\u043E\u043A\u043E\u0439");
  const trimmed = raw.trim();
  if (trimmed.length === 0) return reject("\u0412\u0441\u0442\u0430\u0432\u044C\u0442\u0435 \u0441\u0441\u044B\u043B\u043A\u0443 \u043D\u0430 \u0432\u0438\u0434\u0435\u043E Rutube");
  if (trimmed.length > MAX_URL_LENGTH) return reject("\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0434\u043B\u0438\u043D\u043D\u0430\u044F \u0441\u0441\u044B\u043B\u043A\u0430");
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return reject("\u042D\u0442\u043E \u043D\u0435 \u043F\u043E\u0445\u043E\u0436\u0435 \u043D\u0430 \u0441\u0441\u044B\u043B\u043A\u0443");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return reject("\u041F\u043E\u0434\u0434\u0435\u0440\u0436\u0438\u0432\u0430\u044E\u0442\u0441\u044F \u0442\u043E\u043B\u044C\u043A\u043E http(s)-\u0441\u0441\u044B\u043B\u043A\u0438 \u043D\u0430 rutube.ru");
  }
  if (url.username !== "" || url.password !== "") {
    return reject("\u0421\u0441\u044B\u043B\u043A\u0430 \u043D\u0435 \u0434\u043E\u043B\u0436\u043D\u0430 \u0441\u043E\u0434\u0435\u0440\u0436\u0430\u0442\u044C \u043B\u043E\u0433\u0438\u043D \u0438\u043B\u0438 \u043F\u0430\u0440\u043E\u043B\u044C");
  }
  if (!RUTUBE_HOSTS.has(url.hostname.toLowerCase())) {
    return reject("\u041F\u043E\u0434\u0434\u0435\u0440\u0436\u0438\u0432\u0430\u0435\u0442\u0441\u044F \u0442\u043E\u043B\u044C\u043A\u043E rutube.ru \u2014 \u0434\u0440\u0443\u0433\u0438\u0435 \u0441\u0430\u0439\u0442\u044B \u0432\u0441\u0442\u0440\u043E\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F");
  }
  if (url.port !== "" && url.port !== "443" && url.port !== "80") {
    return reject("\u041D\u0435\u0441\u0442\u0430\u043D\u0434\u0430\u0440\u0442\u043D\u044B\u0439 \u043F\u043E\u0440\u0442 \u0432 \u0441\u0441\u044B\u043B\u043A\u0435 Rutube \u043D\u0435 \u043F\u043E\u0434\u0434\u0435\u0440\u0436\u0438\u0432\u0430\u0435\u0442\u0441\u044F");
  }
  const segments = url.pathname.split("/").filter((s) => s.length > 0);
  const first = segments[0]?.toLowerCase();
  const second = segments[1];
  let candidate = null;
  if (first === "video" && typeof second === "string") {
    const lower = second.toLowerCase();
    if (lower !== "private" && lower !== "person") candidate = second;
  } else if (first === "play" && second?.toLowerCase() === "embed" && typeof segments[2] === "string") {
    candidate = segments[2];
  }
  if (candidate === null || !VIDEO_ID_PATTERN.test(candidate)) {
    return reject("\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u043D\u0430\u0439\u0442\u0438 ID \u0432\u0438\u0434\u0435\u043E. \u041F\u043E\u0434\u043E\u0439\u0434\u0451\u0442 \u0441\u0441\u044B\u043B\u043A\u0430 \u0432\u0438\u0434\u0430 https://rutube.ru/video/<id>/ \u0438\u043B\u0438 https://rutube.ru/play/embed/<id>");
  }
  return { ok: true, videoId: candidate.toLowerCase() };
}
__name(parseRutubeUrl, "parseRutubeUrl");

// ../src/server/roomReducer.ts
function resetPlayback(now) {
  return { position: 0, playing: false, rate: 1, updatedAt: now };
}
__name(resetPlayback, "resetPlayback");
function forcedPlayback(position, playing, now) {
  return { position: Math.max(0, position), playing, rate: 1, updatedAt: now };
}
__name(forcedPlayback, "forcedPlayback");
function nextPlayback(current, action, position, now) {
  const pos = Math.max(0, position);
  switch (action) {
    case "play":
      return { position: pos, playing: true, rate: 1, updatedAt: now };
    case "pause":
      return { position: pos, playing: false, rate: 1, updatedAt: now };
    case "seek":
      return { position: pos, playing: current.playing, rate: 1, updatedAt: now };
  }
}
__name(nextPlayback, "nextPlayback");

// roomCore.ts
var DEFAULT_HOST_GRACE_MS = 12e4;
var DEFAULT_EMPTY_GRACE_MS = 6e4;
var DEFAULT_MAX_PARTICIPANTS = 16;
var RoomCore = class _RoomCore {
  constructor(state, options = {}) {
    this.state = state;
    this.hostGraceMs = options.hostGraceMs ?? DEFAULT_HOST_GRACE_MS;
    this.emptyGraceMs = options.emptyGraceMs ?? DEFAULT_EMPTY_GRACE_MS;
    this.maxParticipants = options.maxParticipants ?? DEFAULT_MAX_PARTICIPANTS;
  }
  state;
  static {
    __name(this, "RoomCore");
  }
  conns = /* @__PURE__ */ new Map();
  outbox = [];
  hostGraceMs;
  emptyGraceMs;
  maxParticipants;
  /** Создаёт новую комнату; hostToken возвращается один раз, в состоянии лежит только SHA-256. */
  static async create(roomId, now, options = {}) {
    const hostToken = randomHostToken();
    const state = {
      id: roomId,
      createdAt: now,
      hostId: "",
      hostTokenHash: await sha256Hex(hostToken),
      hostOfflineSince: null,
      emptySince: now,
      source: null,
      playback: resetPlayback(now),
      revision: 0,
      participants: {}
    };
    return { core: new _RoomCore(state, options), hostToken };
  }
  static fromState(state, options = {}) {
    return new _RoomCore(state, options);
  }
  /** Сериализуемое состояние для storage (без соединений). */
  serialize() {
    return this.state;
  }
  /** Забирает накопленные исходящие сообщения. Вызывающий (DO) сам их отправляет. */
  drain() {
    const items = this.outbox;
    this.outbox = [];
    return items;
  }
  /** Восстанавливает привязку соединения после пробуждения DO из гибернации. */
  rebind(participantId, conn) {
    let set = this.conns.get(participantId);
    if (!set) {
      set = /* @__PURE__ */ new Set();
      this.conns.set(participantId, set);
    }
    set.add(conn);
  }
  onlineCount() {
    return Object.values(this.state.participants).filter((p) => p.online).length;
  }
  debugState() {
    return {
      revision: this.state.revision,
      playback: { ...this.state.playback },
      source: this.state.source ? { ...this.state.source } : null,
      hostId: this.state.hostId,
      hostOfflineSince: this.state.hostOfflineSince
    };
  }
  async join(participantId, nickname, hostToken, conn, now) {
    const room = this.state;
    let role = "guest";
    if (typeof hostToken === "string" && hostToken.length > 0) {
      if (!await tokenMatches(room, hostToken)) return { ok: false, code: "not_host", message: "\u041A\u043B\u044E\u0447 \u0441\u043E\u0437\u0434\u0430\u0442\u0435\u043B\u044F \u043A\u043E\u043C\u043D\u0430\u0442\u044B \u043D\u0435\u0434\u0435\u0439\u0441\u0442\u0432\u0438\u0442\u0435\u043B\u0435\u043D" };
      role = "host";
    } else if (room.hostId === participantId) {
      return { ok: false, code: "not_host", message: "\u0418\u0434\u0435\u043D\u0442\u0438\u0444\u0438\u043A\u0430\u0442\u043E\u0440 \u0441\u043E\u0437\u0434\u0430\u0442\u0435\u043B\u044F \u043A\u043E\u043C\u043D\u0430\u0442\u044B \u0437\u0430\u0449\u0438\u0449\u0451\u043D" };
    }
    if (role === "host" && room.hostId !== participantId) {
      const previousHost = room.hostId ? room.participants[room.hostId] : void 0;
      if (previousHost) {
        if ((this.conns.get(previousHost.id)?.size ?? 0) > 0) previousHost.role = "guest";
        else {
          delete room.participants[previousHost.id];
          this.conns.delete(previousHost.id);
        }
      }
      room.hostId = participantId;
      room.hostOfflineSince = null;
    }
    let record = room.participants[participantId];
    if (!record) {
      if (Object.keys(room.participants).length >= this.maxParticipants) return { ok: false, code: "room_full", message: "\u0412 \u043A\u043E\u043C\u043D\u0430\u0442\u0435 \u0443\u0436\u0435 \u0441\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u0443\u0447\u0430\u0441\u0442\u043D\u0438\u043A\u043E\u0432" };
      record = { id: participantId, nickname, role, online: true };
      room.participants[participantId] = record;
    }
    record.role = role;
    record.nickname = nickname;
    record.online = true;
    this.rebind(participantId, conn);
    if (role === "host") room.hostOfflineSince = null;
    room.emptySince = null;
    return { ok: true, role: record.role, snapshot: this.snapshot(), serverNow: now };
  }
  disconnect(participantId, conn, now) {
    const set = this.conns.get(participantId);
    if (!set || !set.delete(conn)) return;
    if (set.size > 0) return;
    const record = this.state.participants[participantId];
    if (!record) return;
    record.online = false;
    if (record.id === this.state.hostId) this.state.hostOfflineSince = now;
    const anyOnline = Object.values(this.state.participants).some((p) => p.online);
    if (!anyOnline) this.state.emptySince = now;
    this.sendPresence();
  }
  announcePresence() {
    this.sendPresence();
  }
  setSource(participantId, url, reply, now) {
    const room = this.state;
    if (!this.isHost(participantId)) return this.sendError(reply, "not_host", "\u041C\u0435\u043D\u044F\u0442\u044C \u0438\u0441\u0442\u043E\u0447\u043D\u0438\u043A \u043C\u043E\u0436\u0435\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0441\u043E\u0437\u0434\u0430\u0442\u0435\u043B\u044C \u043A\u043E\u043C\u043D\u0430\u0442\u044B");
    const parsed = parseRutubeUrl(url);
    if (!parsed.ok) return this.sendError(reply, "invalid_source", parsed.error);
    room.source = { provider: "rutube", videoId: parsed.videoId };
    room.playback = resetPlayback(now);
    room.revision += 1;
    this.broadcastPlayback({ force: true, sourceChanged: true }, now);
  }
  intent(participantId, action, position, reply, now) {
    const room = this.state;
    if (!this.isHost(participantId)) return this.sendError(reply, "not_host", "\u0423\u043F\u0440\u0430\u0432\u043B\u044F\u0442\u044C \u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u043E\u043C \u043C\u043E\u0436\u0435\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0441\u043E\u0437\u0434\u0430\u0442\u0435\u043B\u044C \u043A\u043E\u043C\u043D\u0430\u0442\u044B");
    if (!room.source) return this.sendError(reply, "no_source", "\u0412\u0438\u0434\u0435\u043E \u0435\u0449\u0451 \u043D\u0435 \u0432\u044B\u0431\u0440\u0430\u043D\u043E");
    room.playback = nextPlayback(room.playback, action, position, now);
    room.revision += 1;
    this.broadcastPlayback({ force: false, sourceChanged: false }, now);
  }
  force(participantId, position, playing, reply, now) {
    const room = this.state;
    if (!this.isHost(participantId)) return this.sendError(reply, "not_host", "\u041F\u0440\u0438\u043D\u0443\u0434\u0438\u0442\u0435\u043B\u044C\u043D\u0430\u044F \u0441\u0438\u043D\u0445\u0440\u043E\u043D\u0438\u0437\u0430\u0446\u0438\u044F \u0434\u043E\u0441\u0442\u0443\u043F\u043D\u0430 \u0442\u043E\u043B\u044C\u043A\u043E \u0441\u043E\u0437\u0434\u0430\u0442\u0435\u043B\u044E \u043A\u043E\u043C\u043D\u0430\u0442\u044B");
    if (!room.source) return this.sendError(reply, "no_source", "\u0412\u0438\u0434\u0435\u043E \u0435\u0449\u0451 \u043D\u0435 \u0432\u044B\u0431\u0440\u0430\u043D\u043E");
    room.playback = forcedPlayback(position, playing, now);
    room.revision += 1;
    this.broadcastPlayback({ force: true, sourceChanged: false }, now);
  }
  requestSync(participantId, reply, now) {
    if (!this.state.participants[participantId]) return this.sendError(reply, "bad_message", "\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u043E\u0439\u0434\u0438\u0442\u0435 \u0432 \u043A\u043E\u043C\u043D\u0430\u0442\u0443");
    this.outbox.push({ conn: reply, message: { type: "room:snapshot", snapshot: this.snapshot(), serverNow: now } });
  }
  /**
   * Закрывает комнату при истёкшем grace-периоде хоста или удаляет пустую.
   * Возвращает 'closed' (нужно удалить состояние), 'deleted' или null.
   */
  sweep(now) {
    const room = this.state;
    if (room.hostOfflineSince !== null && now - room.hostOfflineSince >= this.hostGraceMs) {
      const message = { type: "room:closed", reason: "host_timeout" };
      for (const conn of this.allConns()) this.outbox.push({ conn, message, close: true });
      for (const set of this.conns.values()) set.clear();
      for (const p of Object.values(room.participants)) p.online = false;
      return "closed";
    }
    if (room.emptySince !== null && now - room.emptySince >= this.emptyGraceMs) return "deleted";
    return null;
  }
  /** Ближайший момент, когда sweep должен сработать (для alarm Durable Object), или null. */
  nextDeadline() {
    const room = this.state;
    const deadlines = [];
    if (room.hostOfflineSince !== null) deadlines.push(room.hostOfflineSince + this.hostGraceMs);
    if (room.emptySince !== null) deadlines.push(room.emptySince + this.emptyGraceMs);
    return deadlines.length > 0 ? Math.min(...deadlines) : null;
  }
  isHost(participantId) {
    return this.state.hostId !== "" && participantId === this.state.hostId && this.state.participants[participantId]?.role === "host";
  }
  snapshot() {
    return {
      roomId: this.state.id,
      source: this.state.source ? { ...this.state.source } : null,
      playback: { ...this.state.playback },
      revision: this.state.revision,
      hostId: this.state.hostId || null,
      participants: this.participantInfos()
    };
  }
  participantInfos() {
    return Object.values(this.state.participants).map((p) => ({ id: p.id, nickname: p.nickname, role: p.role, online: p.online }));
  }
  allConns() {
    const all = [];
    for (const set of this.conns.values()) for (const conn of set) all.push(conn);
    return all;
  }
  sendPresence() {
    const message = { type: "room:presence", participants: this.participantInfos(), hostId: this.state.hostId || null };
    for (const conn of this.allConns()) this.outbox.push({ conn, message });
  }
  broadcastPlayback(flags, now) {
    const message = {
      type: "room:playback",
      playback: { ...this.state.playback },
      source: this.state.source ? { ...this.state.source } : null,
      revision: this.state.revision,
      serverNow: now,
      force: flags.force,
      sourceChanged: flags.sourceChanged
    };
    for (const conn of this.allConns()) this.outbox.push({ conn, message });
  }
  sendError(conn, code, message) {
    this.outbox.push({ conn, message: { type: "room:error", code, message } });
  }
};
async function tokenMatches(room, token) {
  return timingSafeEqualHex(await sha256Hex(token), room.hostTokenHash);
}
__name(tokenMatches, "tokenMatches");

// room-do.ts
var STATE_KEY = "state";
var MAX_MESSAGES_PER_SECOND = 60;
function num(value) {
  if (value === void 0) return void 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : void 0;
}
__name(num, "num");
var RoomDO = class extends DurableObject {
  static {
    __name(this, "RoomDO");
  }
  core = null;
  loaded = false;
  sessions = /* @__PURE__ */ new Map();
  /** Сериализует обработчики: события DO могут пересекаться на await. */
  tail = Promise.resolve();
  run(fn) {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => void 0);
    return next;
  }
  options() {
    return {
      hostGraceMs: num(this.env.HOST_GRACE_MS),
      emptyGraceMs: num(this.env.EMPTY_GRACE_MS),
      maxParticipants: num(this.env.MAX_PARTICIPANTS)
    };
  }
  /** Загружает состояние из storage (после первого запуска или пробуждения из гибернации). */
  async load() {
    if (this.loaded) return this.core;
    const state = await this.ctx.storage.get(STATE_KEY);
    if (!state) {
      this.core = null;
      this.loaded = true;
      return null;
    }
    const core = RoomCore.fromState(state, this.options());
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (att?.participantId) core.rebind(att.participantId, ws);
    }
    this.core = core;
    this.loaded = true;
    return core;
  }
  session(ws) {
    let s = this.sessions.get(ws);
    if (!s) {
      const att = ws.deserializeAttachment();
      s = { participantId: att?.participantId ?? null, windowStart: 0, windowCount: 0 };
      this.sessions.set(ws, s);
    }
    return s;
  }
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/__create" && request.method === "POST") {
      return this.run(async () => {
        const existing = await this.ctx.storage.get(STATE_KEY);
        if (existing) return Response.json({ error: "exists" }, { status: 409 });
        const roomId = url.searchParams.get("id") ?? "";
        const { core, hostToken } = await RoomCore.create(roomId, Date.now(), this.options());
        this.core = core;
        this.loaded = true;
        await this.persist(core);
        await this.scheduleAlarm(core);
        return Response.json({ roomId, hostToken });
      });
    }
    if (url.pathname === "/ws") {
      if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
        return new Response("Upgrade Required", { status: 426 });
      }
      return this.run(async () => {
        await this.load();
        const pair = new WebSocketPair();
        const server = pair[1];
        server.serializeAttachment({ participantId: null });
        this.ctx.acceptWebSocket(server);
        return new Response(null, { status: 101, webSocket: pair[0] });
      });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  /** Входящее сообщение от клиента (в т.ч. после пробуждения из гибернации). */
  async webSocketMessage(ws, message) {
    await this.run(async () => {
      const core = await this.load();
      const session = this.session(ws);
      const now = Date.now();
      if (typeof message !== "string") {
        this.sendError(ws, "bad_message", "\u041E\u0436\u0438\u0434\u0430\u0435\u0442\u0441\u044F \u0442\u0435\u043A\u0441\u0442\u043E\u0432\u043E\u0435 JSON-\u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435");
        return;
      }
      if (message.length > MAX_MESSAGE_CHARS) {
        this.sendError(ws, "bad_message", "\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u0431\u043E\u043B\u044C\u0448\u043E\u0435 \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435");
        return;
      }
      if (now - session.windowStart >= 1e3) {
        session.windowStart = now;
        session.windowCount = 0;
      }
      session.windowCount += 1;
      if (session.windowCount > MAX_MESSAGES_PER_SECOND) {
        this.sendError(ws, "rate_limited", "\u0421\u043B\u0438\u0448\u043A\u043E\u043C \u043C\u043D\u043E\u0433\u043E \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0439, \u0441\u0431\u0430\u0432\u044C\u0442\u0435 \u0442\u0435\u043C\u043F");
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(message);
      } catch {
        this.sendError(ws, "bad_message", "\u041D\u0435\u043A\u043E\u0440\u0440\u0435\u043A\u0442\u043D\u044B\u0439 JSON");
        return;
      }
      const result = parseClientMessage(parsed);
      if (!result.ok) {
        this.sendError(ws, result.code, result.message);
        return;
      }
      const msg = result.value;
      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong", t0: msg.t0, serverNow: Date.now() }));
        return;
      }
      if (msg.type === "room:join") {
        if (session.participantId) {
          core?.disconnect(session.participantId, ws, now);
          session.participantId = null;
          ws.serializeAttachment({ participantId: null });
        }
        if (!core) {
          this.sendError(ws, "room_not_found", "\u041A\u043E\u043C\u043D\u0430\u0442\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430 \u0438\u043B\u0438 \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
          await this.flush(null);
          return;
        }
        if (msg.roomId !== core.state.id) {
          this.sendError(ws, "room_not_found", "\u041A\u043E\u043C\u043D\u0430\u0442\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430 \u0438\u043B\u0438 \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
          await this.flush(core);
          return;
        }
        const joined = await core.join(msg.participantId, msg.nickname, msg.hostToken, ws, now);
        if (!joined.ok) {
          this.sendError(ws, joined.code, joined.message);
          await this.flush(core);
          return;
        }
        session.participantId = msg.participantId;
        ws.serializeAttachment({ participantId: msg.participantId });
        this.send(ws, { type: "room:joined", participantId: msg.participantId, role: joined.role, snapshot: joined.snapshot, serverNow: joined.serverNow });
        core.announcePresence();
        await this.persist(core);
        await this.scheduleAlarm(core);
        await this.flush(core);
        return;
      }
      if (!session.participantId || !core) {
        if (!core) this.sendError(ws, "room_not_found", "\u041A\u043E\u043C\u043D\u0430\u0442\u0430 \u043D\u0435 \u043D\u0430\u0439\u0434\u0435\u043D\u0430 \u0438\u043B\u0438 \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u0430");
        else this.sendError(ws, "bad_message", "\u0421\u043D\u0430\u0447\u0430\u043B\u0430 \u0432\u043E\u0439\u0434\u0438\u0442\u0435 \u0432 \u043A\u043E\u043C\u043D\u0430\u0442\u0443 (room:join)");
        return;
      }
      const participantId = session.participantId;
      switch (msg.type) {
        case "source:set":
          core.setSource(participantId, msg.url, ws, now);
          break;
        case "playback:intent":
          core.intent(participantId, msg.action, msg.position, ws, now);
          break;
        case "sync:request":
          core.requestSync(participantId, ws, now);
          break;
        case "sync:force":
          core.force(participantId, msg.position, msg.playing, ws, now);
          break;
      }
      await this.persist(core);
      await this.flush(core);
    });
  }
  async webSocketClose(ws, code, reason, _wasClean) {
    try {
      ws.close(code, reason);
    } catch {
    }
    await this.run(async () => {
      const core = await this.load();
      const session = this.session(ws);
      if (core && session.participantId) {
        core.rebind(session.participantId, ws);
        core.disconnect(session.participantId, ws, Date.now());
        await this.persist(core);
        await this.scheduleAlarm(core);
        await this.flush(core);
      }
      this.sessions.delete(ws);
    });
  }
  async webSocketError(ws, _error) {
    try {
      ws.close(1011, "socket error");
    } catch {
    }
  }
  /** Срабатывает по alarm: закрывает комнату с истёкшим grace-периодом хоста или удаляет пустую. */
  async alarm() {
    await this.run(async () => {
      const core = await this.load();
      if (!core) {
        await this.ctx.storage.deleteAlarm();
        return;
      }
      const result = core.sweep(Date.now());
      if (result === null) {
        await this.persist(core);
        await this.scheduleAlarm(core);
        await this.flush(core);
        return;
      }
      await this.flush(core);
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1e3, result === "closed" ? "room closed" : "abandoned");
        } catch {
        }
      }
      this.sessions.clear();
      this.core = null;
      this.loaded = true;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }
  async persist(core) {
    await this.ctx.storage.put(STATE_KEY, core.serialize());
  }
  async scheduleAlarm(core) {
    const deadline = core.nextDeadline();
    if (deadline === null) {
      if (await this.ctx.storage.getAlarm() !== null) await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(deadline);
    }
  }
  send(ws, message) {
    ws.send(JSON.stringify(message));
  }
  sendError(ws, code, message) {
    this.send(ws, { type: "room:error", code, message });
  }
  async flush(core) {
    if (!core) return;
    for (const item of core.drain()) {
      const ws = item.conn;
      try {
        ws.send(JSON.stringify(item.message));
      } catch {
      }
      if (item.close) {
        try {
          ws.close(1e3, "closed");
        } catch {
        }
      }
    }
  }
};

// index.ts
function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS ?? "").split(",").map((value) => value.trim().replace(/\/+$/, "")).filter((value) => value.length > 0 && value !== "*");
}
__name(allowedOrigins, "allowedOrigins");
function isOriginAllowed(request, url, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  const list = allowedOrigins(env);
  if (list.includes(origin)) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}
__name(isOriginAllowed, "isOriginAllowed");
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return { Vary: "Origin" };
  const list = allowedOrigins(env);
  if (list.includes(origin)) {
    return { "Access-Control-Allow-Origin": origin, Vary: "Origin" };
  }
  return { Vary: "Origin" };
}
__name(corsHeaders, "corsHeaders");
function json(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
}
__name(json, "json");
var index_default = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();
    const cors = corsHeaders(request, env);
    if (method === "OPTIONS") {
      if (request.headers.get("Origin") && cors["Access-Control-Allow-Origin"] === void 0) {
        return new Response(null, { status: 403, headers: { Vary: "Origin" } });
      }
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "600"
        }
      });
    }
    if (url.pathname === "/api/health" && method === "GET") {
      return json({ ok: true, protocol: PROTOCOL_VERSION, backend: "cloudflare-durable-objects" }, 200, cors);
    }
    if (url.pathname === "/api/rooms" && method === "POST") {
      const roomId = randomRoomId();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      const created = await stub.fetch(`https://room.internal/__create?id=${roomId}`, { method: "POST" });
      if (!created.ok) return json({ error: "\u041D\u0435 \u0443\u0434\u0430\u043B\u043E\u0441\u044C \u0441\u043E\u0437\u0434\u0430\u0442\u044C \u043A\u043E\u043C\u043D\u0430\u0442\u0443" }, 503, cors);
      const data = await created.json();
      return json({ roomId: data.roomId, hostToken: data.hostToken, inviteUrl: `/room/${data.roomId}` }, 201, cors);
    }
    if (url.pathname === "/ws" && method === "GET") {
      const roomId = url.searchParams.get("room") ?? "";
      if (!ROOM_ID_PATTERN.test(roomId)) {
        return json({ error: "\u0423\u043A\u0430\u0436\u0438\u0442\u0435 ?room=<id \u043A\u043E\u043C\u043D\u0430\u0442\u044B>" }, 400, cors);
      }
      if ((request.headers.get("Upgrade") ?? "").toLowerCase() !== "websocket") {
        return json({ error: "Upgrade Required" }, 426, cors);
      }
      if (!isOriginAllowed(request, url, env)) {
        return new Response("Forbidden origin", { status: 403, headers: { Vary: "Origin" } });
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      return stub.fetch(request);
    }
    return json({ error: "not_found" }, 404, cors);
  }
};

// C:/Users/Bonni/AppData/Local/npm-cache/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// C:/Users/Bonni/AppData/Local/npm-cache/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-UnFHNs/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = index_default;

// C:/Users/Bonni/AppData/Local/npm-cache/_npx/c943b712072b77c4/node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-UnFHNs/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  RoomDO,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=index.js.map
