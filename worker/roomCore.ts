/**
 * Чистая логика одной комнаты без Node-API и без транспорта.
 * Используется Durable Object (worker/room-do.ts) и юнит-тестами.
 * Семантика совпадает с Node-версией src/server/rooms.ts (RoomStore), один-в-один по протоколу.
 */
import type { ErrorCode, ParticipantInfo, PlaybackAction, PlaybackState, Role, RoomSnapshot, ServerMessage, Source } from '../src/shared/protocol';
import { parseRutubeUrl } from '../src/shared/rutube';
import { forcedPlayback, nextPlayback, resetPlayback } from '../src/server/roomReducer';
import { randomHostToken, sha256Hex, timingSafeEqualHex } from './ids';

/** Непрозрачный идентификатор соединения (в DO — WebSocket). */
export type Conn = object;

export type Outbound = { conn: Conn; message: ServerMessage; close?: boolean };

export type ParticipantState = { id: string; nickname: string; role: Role; online: boolean };

/** Сериализуемое состояние комнаты (хранится в Durable Object storage). */
export type RoomState = {
  id: string;
  createdAt: number;
  hostId: string;
  hostTokenHash: string;
  hostOfflineSince: number | null;
  emptySince: number | null;
  source: Source | null;
  playback: PlaybackState;
  revision: number;
  participants: Record<string, ParticipantState>;
};

export type RoomCoreOptions = {
  hostGraceMs?: number;
  emptyGraceMs?: number;
  maxParticipants?: number;
};

export type JoinResult =
  | { ok: true; role: Role; snapshot: RoomSnapshot; serverNow: number }
  | { ok: false; code: ErrorCode; message: string };

export const DEFAULT_HOST_GRACE_MS = 120_000;
export const DEFAULT_EMPTY_GRACE_MS = 60_000;
export const DEFAULT_MAX_PARTICIPANTS = 16;

export class RoomCore {
  private readonly conns = new Map<string, Set<Conn>>();
  private outbox: Outbound[] = [];
  readonly hostGraceMs: number;
  readonly emptyGraceMs: number;
  readonly maxParticipants: number;

  constructor(
    public state: RoomState,
    options: RoomCoreOptions = {},
  ) {
    this.hostGraceMs = options.hostGraceMs ?? DEFAULT_HOST_GRACE_MS;
    this.emptyGraceMs = options.emptyGraceMs ?? DEFAULT_EMPTY_GRACE_MS;
    this.maxParticipants = options.maxParticipants ?? DEFAULT_MAX_PARTICIPANTS;
  }

  /** Создаёт новую комнату; hostToken возвращается один раз, в состоянии лежит только SHA-256. */
  static async create(roomId: string, now: number, options: RoomCoreOptions = {}): Promise<{ core: RoomCore; hostToken: string }> {
    const hostToken = randomHostToken();
    const state: RoomState = {
      id: roomId,
      createdAt: now,
      hostId: '',
      hostTokenHash: await sha256Hex(hostToken),
      hostOfflineSince: null,
      emptySince: now,
      source: null,
      playback: resetPlayback(now),
      revision: 0,
      participants: {},
    };
    return { core: new RoomCore(state, options), hostToken };
  }

  static fromState(state: RoomState, options: RoomCoreOptions = {}): RoomCore {
    return new RoomCore(state, options);
  }

  /** Сериализуемое состояние для storage (без соединений). */
  serialize(): RoomState {
    return this.state;
  }

  /** Забирает накопленные исходящие сообщения. Вызывающий (DO) сам их отправляет. */
  drain(): Outbound[] {
    const items = this.outbox;
    this.outbox = [];
    return items;
  }

  /** Восстанавливает привязку соединения после пробуждения DO из гибернации. */
  rebind(participantId: string, conn: Conn): void {
    let set = this.conns.get(participantId);
    if (!set) {
      set = new Set();
      this.conns.set(participantId, set);
    }
    set.add(conn);
  }

  onlineCount(): number {
    return Object.values(this.state.participants).filter((p) => p.online).length;
  }

  debugState(): { revision: number; playback: PlaybackState; source: Source | null; hostId: string; hostOfflineSince: number | null } {
    return {
      revision: this.state.revision,
      playback: { ...this.state.playback },
      source: this.state.source ? { ...this.state.source } : null,
      hostId: this.state.hostId,
      hostOfflineSince: this.state.hostOfflineSince,
    };
  }

  async join(participantId: string, nickname: string, hostToken: string | undefined, conn: Conn, now: number): Promise<JoinResult> {
    const room = this.state;

    let role: Role = 'guest';
    if (typeof hostToken === 'string' && hostToken.length > 0) {
      if (!(await tokenMatches(room, hostToken))) return { ok: false, code: 'not_host', message: 'Ключ создателя комнаты недействителен' };
      role = 'host';
    } else if (room.hostId === participantId) {
      // participantId хоста виден в presence, поэтому без токена занять его нельзя.
      return { ok: false, code: 'not_host', message: 'Идентификатор создателя комнаты защищён' };
    }

    if (role === 'host' && room.hostId !== participantId) {
      // Создатель вернулся с тем же hostToken, но в новой вкладке/после чистки sessionStorage.
      const previousHost = room.hostId ? room.participants[room.hostId] : undefined;
      if (previousHost) {
        if ((this.conns.get(previousHost.id)?.size ?? 0) > 0) previousHost.role = 'guest';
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
      if (Object.keys(room.participants).length >= this.maxParticipants) return { ok: false, code: 'room_full', message: 'В комнате уже слишком много участников' };
      record = { id: participantId, nickname, role, online: true };
      room.participants[participantId] = record;
    }

    record.role = role;
    record.nickname = nickname;
    record.online = true;
    this.rebind(participantId, conn);
    if (role === 'host') room.hostOfflineSince = null;
    room.emptySince = null;

    return { ok: true, role: record.role, snapshot: this.snapshot(), serverNow: now };
  }

  disconnect(participantId: string, conn: Conn, now: number): void {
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

  announcePresence(): void {
    this.sendPresence();
  }

  setSource(participantId: string, url: string, reply: Conn, now: number): void {
    const room = this.state;
    if (!this.isHost(participantId)) return this.sendError(reply, 'not_host', 'Менять источник может только создатель комнаты');
    const parsed = parseRutubeUrl(url);
    if (!parsed.ok) return this.sendError(reply, 'invalid_source', parsed.error);
    room.source = { provider: 'rutube', videoId: parsed.videoId };
    room.playback = resetPlayback(now);
    room.revision += 1;
    this.broadcastPlayback({ force: true, sourceChanged: true }, now);
  }

  intent(participantId: string, action: PlaybackAction, position: number, reply: Conn, now: number): void {
    const room = this.state;
    if (!this.isHost(participantId)) return this.sendError(reply, 'not_host', 'Управлять просмотром может только создатель комнаты');
    if (!room.source) return this.sendError(reply, 'no_source', 'Видео ещё не выбрано');
    room.playback = nextPlayback(room.playback, action, position, now);
    room.revision += 1;
    this.broadcastPlayback({ force: false, sourceChanged: false }, now);
  }

  force(participantId: string, position: number, playing: boolean, reply: Conn, now: number): void {
    const room = this.state;
    if (!this.isHost(participantId)) return this.sendError(reply, 'not_host', 'Принудительная синхронизация доступна только создателю комнаты');
    if (!room.source) return this.sendError(reply, 'no_source', 'Видео ещё не выбрано');
    room.playback = forcedPlayback(position, playing, now);
    room.revision += 1;
    this.broadcastPlayback({ force: true, sourceChanged: false }, now);
  }

  requestSync(participantId: string, reply: Conn, now: number): void {
    if (!this.state.participants[participantId]) return this.sendError(reply, 'bad_message', 'Сначала войдите в комнату');
    this.outbox.push({ conn: reply, message: { type: 'room:snapshot', snapshot: this.snapshot(), serverNow: now } });
  }

  /**
   * Закрывает комнату при истёкшем grace-периоде хоста или удаляет пустую.
   * Возвращает 'closed' (нужно удалить состояние), 'deleted' или null.
   */
  sweep(now: number): 'closed' | 'deleted' | null {
    const room = this.state;
    if (room.hostOfflineSince !== null && now - room.hostOfflineSince >= this.hostGraceMs) {
      const message: ServerMessage = { type: 'room:closed', reason: 'host_timeout' };
      for (const conn of this.allConns()) this.outbox.push({ conn, message, close: true });
      for (const set of this.conns.values()) set.clear();
      for (const p of Object.values(room.participants)) p.online = false;
      return 'closed';
    }
    if (room.emptySince !== null && now - room.emptySince >= this.emptyGraceMs) return 'deleted';
    return null;
  }

  /** Ближайший момент, когда sweep должен сработать (для alarm Durable Object), или null. */
  nextDeadline(): number | null {
    const room = this.state;
    const deadlines: number[] = [];
    if (room.hostOfflineSince !== null) deadlines.push(room.hostOfflineSince + this.hostGraceMs);
    if (room.emptySince !== null) deadlines.push(room.emptySince + this.emptyGraceMs);
    return deadlines.length > 0 ? Math.min(...deadlines) : null;
  }

  private isHost(participantId: string): boolean {
    return this.state.hostId !== '' && participantId === this.state.hostId && this.state.participants[participantId]?.role === 'host';
  }

  private snapshot(): RoomSnapshot {
    return {
      roomId: this.state.id,
      source: this.state.source ? { ...this.state.source } : null,
      playback: { ...this.state.playback },
      revision: this.state.revision,
      hostId: this.state.hostId || null,
      participants: this.participantInfos(),
    };
  }

  private participantInfos(): ParticipantInfo[] {
    return Object.values(this.state.participants).map((p) => ({ id: p.id, nickname: p.nickname, role: p.role, online: p.online }));
  }

  private allConns(): Conn[] {
    const all: Conn[] = [];
    for (const set of this.conns.values()) for (const conn of set) all.push(conn);
    return all;
  }

  private sendPresence(): void {
    const message: ServerMessage = { type: 'room:presence', participants: this.participantInfos(), hostId: this.state.hostId || null };
    for (const conn of this.allConns()) this.outbox.push({ conn, message });
  }

  private broadcastPlayback(flags: { force: boolean; sourceChanged: boolean }, now: number): void {
    const message: ServerMessage = {
      type: 'room:playback',
      playback: { ...this.state.playback },
      source: this.state.source ? { ...this.state.source } : null,
      revision: this.state.revision,
      serverNow: now,
      force: flags.force,
      sourceChanged: flags.sourceChanged,
    };
    for (const conn of this.allConns()) this.outbox.push({ conn, message });
  }

  private sendError(conn: Conn, code: ErrorCode, message: string): void {
    this.outbox.push({ conn, message: { type: 'room:error', code, message } });
  }
}

async function tokenMatches(room: RoomState, token: string): Promise<boolean> {
  return timingSafeEqualHex(await sha256Hex(token), room.hostTokenHash);
}
