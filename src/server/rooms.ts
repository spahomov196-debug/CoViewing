import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  ErrorCode,
  ParticipantInfo,
  PlaybackAction,
  PlaybackState,
  Role,
  RoomSnapshot,
  ServerMessage,
  Source,
} from '../shared/protocol';
import { parseRutubeUrl } from '../shared/rutube';
import { forcedPlayback, nextPlayback, resetPlayback } from './roomReducer';

/** Транспорт, через который хранилище отвечает участнику. Реализуется WebSocket-слоем. */
export interface Connection {
  send(message: ServerMessage): void;
  close?(): void;
}

type ParticipantRecord = {
  id: string;
  nickname: string;
  role: Role;
  online: boolean;
  connections: Set<Connection>;
};

export type RoomRecord = {
  id: string;
  createdAt: number;
  hostId: string;
  hostTokenHash: string;
  hostOfflineSince: number | null;
  emptySince: number | null;
  participants: Map<string, ParticipantRecord>;
  source: Source | null;
  playback: PlaybackState;
  revision: number;
};

export type RoomStoreOptions = {
  now?: () => number;
  /** Сколько ждём пропавшего хоста, прежде чем закрыть комнату с гостями. */
  hostGraceMs?: number;
  /** Сколько живёт комната, в которой нет ни одного онлайн-участника. */
  emptyGraceMs?: number;
  maxParticipants?: number;
  maxRooms?: number;
  sweepIntervalMs?: number;
};

export type JoinResult =
  | { ok: true; role: Role; snapshot: RoomSnapshot; serverNow: number }
  | { ok: false; code: ErrorCode; message: string };

export type CreatedRoom = { roomId: string; hostToken: string };

const ROOM_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function tokenMatches(room: RoomRecord, token: string): boolean {
  const candidate = Buffer.from(sha256Hex(token), 'hex');
  const expected = Buffer.from(room.hostTokenHash, 'hex');
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

export class RoomStore {
  private readonly rooms = new Map<string, RoomRecord>();
  private readonly now: () => number;
  private readonly hostGraceMs: number;
  private readonly emptyGraceMs: number;
  private readonly maxParticipants: number;
  private readonly maxRooms: number;
  private readonly sweepIntervalMs: number;
  private sweeper: NodeJS.Timeout | null = null;

  constructor(options: RoomStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.hostGraceMs = options.hostGraceMs ?? 120_000;
    this.emptyGraceMs = options.emptyGraceMs ?? 60_000;
    this.maxParticipants = options.maxParticipants ?? 16;
    this.maxRooms = options.maxRooms ?? 500;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 5_000;
  }

  get size(): number {
    return this.rooms.size;
  }

  getRoom(roomId: string): RoomRecord | undefined {
    return this.rooms.get(roomId);
  }

  /**
   * Создаёт пустую комнату. hostToken возвращается ровно один раз — в ответе HTTP;
   * в хранилище лежит только его SHA-256, в snapshot он не попадает.
   */
  createRoom(): CreatedRoom | null {
    this.sweep();
    if (this.rooms.size >= this.maxRooms) return null;
    let roomId: string;
    do {
      // 12 случайных байт → 12 символов алфавита base64url (по одному символу на байт).
      roomId = Array.from(randomBytes(12), (b) => ROOM_ID_ALPHABET[b & 63]).join('');
    } while (this.rooms.has(roomId));
    const hostToken = randomBytes(32).toString('base64url');
    const now = this.now();
    this.rooms.set(roomId, {
      id: roomId,
      createdAt: now,
      // До первого входа создателя hostId формально пуст: занять его нельзя.
      hostId: '',
      hostTokenHash: sha256Hex(hostToken),
      hostOfflineSince: null,
      emptySince: now,
      participants: new Map(),
      source: null,
      playback: resetPlayback(now),
      revision: 0,
    });
    return { roomId, hostToken };
  }

  join(roomId: string, participantId: string, nickname: string, hostToken: string | undefined, conn: Connection): JoinResult {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, code: 'room_not_found', message: 'Комната не найдена или уже закрыта' };
    const now = this.now();

    let role: Role = 'guest';
    if (typeof hostToken === 'string' && hostToken.length > 0) {
      if (!tokenMatches(room, hostToken)) return { ok: false, code: 'not_host', message: 'Ключ создателя комнаты недействителен' };
      role = 'host';
    } else if (room.hostId === participantId) {
      // participantId хоста виден в presence, поэтому без токена занять его нельзя.
      return { ok: false, code: 'not_host', message: 'Идентификатор создателя комнаты защищён' };
    }

    if (role === 'host' && room.hostId !== participantId) {
      // Создатель вернулся с тем же hostToken, но в новой вкладке/после чистки sessionStorage.
      const previousHost = room.hostId ? room.participants.get(room.hostId) : undefined;
      if (previousHost) {
        if (previousHost.connections.size > 0) previousHost.role = 'guest';
        else room.participants.delete(previousHost.id);
      }
      room.hostId = participantId;
      room.hostOfflineSince = null;
    }

    let record = room.participants.get(participantId);
    if (!record) {
      if (room.participants.size >= this.maxParticipants) return { ok: false, code: 'room_full', message: 'В комнате уже слишком много участников' };
      record = { id: participantId, nickname, role, online: true, connections: new Set() };
      room.participants.set(participantId, record);
    }

    record.role = role;
    record.nickname = nickname;
    record.online = true;
    record.connections.add(conn);
    if (role === 'host') {
      room.hostOfflineSince = null;
    }
    room.emptySince = null;

    return { ok: true, role: record.role, snapshot: this.snapshot(room, now), serverNow: now };
  }

  disconnect(roomId: string, participantId: string, conn: Connection): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const record = room.participants.get(participantId);
    if (!record || !record.connections.delete(conn)) return;
    if (record.connections.size > 0) return;

    const now = this.now();
    record.online = false;
    if (record.id === room.hostId) {
      room.hostOfflineSince = now;
    }
    const anyOnline = Array.from(room.participants.values()).some((p) => p.online);
    if (!anyOnline) room.emptySince = now;
    this.sendPresence(room);
  }

  announcePresence(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room) this.sendPresence(room);
  }

  setSource(roomId: string, participantId: string, url: string, reply: Connection): void {
    const room = this.rooms.get(roomId);
    if (!room) return this.sendError(reply, 'room_not_found', 'Комната не найдена или уже закрыта');
    if (!this.isHost(room, participantId)) return this.sendError(reply, 'not_host', 'Менять источник может только создатель комнаты');

    const parsed = parseRutubeUrl(url);
    if (!parsed.ok) return this.sendError(reply, 'invalid_source', parsed.error);

    const now = this.now();
    room.source = { provider: 'rutube', videoId: parsed.videoId };
    room.playback = resetPlayback(now);
    room.revision += 1;
    this.broadcastPlayback(room, { force: true, sourceChanged: true });
  }

  intent(roomId: string, participantId: string, action: PlaybackAction, position: number, reply: Connection): void {
    const room = this.rooms.get(roomId);
    if (!room) return this.sendError(reply, 'room_not_found', 'Комната не найдена или уже закрыта');
    if (!this.isHost(room, participantId)) return this.sendError(reply, 'not_host', 'Управлять просмотром может только создатель комнаты');
    if (!room.source) return this.sendError(reply, 'no_source', 'Видео ещё не выбрано');

    room.playback = nextPlayback(room.playback, action, position, this.now());
    room.revision += 1;
    this.broadcastPlayback(room, { force: false, sourceChanged: false });
  }

  force(roomId: string, participantId: string, position: number, playing: boolean, reply: Connection): void {
    const room = this.rooms.get(roomId);
    if (!room) return this.sendError(reply, 'room_not_found', 'Комната не найдена или уже закрыта');
    if (!this.isHost(room, participantId)) return this.sendError(reply, 'not_host', 'Принудительная синхронизация доступна только создателю комнаты');
    if (!room.source) return this.sendError(reply, 'no_source', 'Видео ещё не выбрано');

    room.playback = forcedPlayback(position, playing, this.now());
    room.revision += 1;
    this.broadcastPlayback(room, { force: true, sourceChanged: false });
  }

  requestSync(roomId: string, participantId: string, reply: Connection): void {
    const room = this.rooms.get(roomId);
    if (!room) return this.sendError(reply, 'room_not_found', 'Комната не найдена или уже закрыта');
    const record = room.participants.get(participantId);
    if (!record) return this.sendError(reply, 'bad_message', 'Сначала войдите в комнату');
    const now = this.now();
    reply.send({ type: 'room:snapshot', snapshot: this.snapshot(room, now), serverNow: now });
  }

  /** Закрывает комнаты с истёкшим grace-периодом. Вызывается по таймеру и вручную в тестах. */
  sweep(now: number = this.now()): void {
    for (const room of Array.from(this.rooms.values())) {
      if (room.hostOfflineSince !== null && now - room.hostOfflineSince >= this.hostGraceMs) {
        this.closeRoom(room, 'host_timeout');
        continue;
      }
      if (room.emptySince !== null && now - room.emptySince >= this.emptyGraceMs) {
        this.rooms.delete(room.id);
      }
    }
  }

  startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), this.sweepIntervalMs);
    this.sweeper.unref();
  }

  stopSweeper(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
  }

  /** Закрывает все комнаты (используется при остановке сервера и в тестах). */
  closeAll(reason: Parameters<RoomStore['closeRoom']>[1] = 'abandoned'): void {
    for (const room of Array.from(this.rooms.values())) this.closeRoom(room, reason);
  }

  private closeRoom(room: RoomRecord, reason: 'host_timeout' | 'abandoned'): void {
    this.rooms.delete(room.id);
    const message: ServerMessage = { type: 'room:closed', reason };
    for (const participant of room.participants.values()) {
      for (const conn of participant.connections) {
        conn.send(message);
        conn.close?.();
      }
      participant.connections.clear();
      participant.online = false;
    }
  }

  private isHost(room: RoomRecord, participantId: string): boolean {
    return room.hostId !== '' && participantId === room.hostId && room.participants.get(participantId)?.role === 'host';
  }

  private snapshot(room: RoomRecord, _now: number): RoomSnapshot {
    return {
      roomId: room.id,
      source: room.source ? { ...room.source } : null,
      playback: { ...room.playback },
      revision: room.revision,
      hostId: room.hostId || null,
      participants: this.participantInfos(room),
    };
  }

  private participantInfos(room: RoomRecord): ParticipantInfo[] {
    return Array.from(room.participants.values()).map((p) => ({ id: p.id, nickname: p.nickname, role: p.role, online: p.online }));
  }

  private sendPresence(room: RoomRecord): void {
    const message: ServerMessage = { type: 'room:presence', participants: this.participantInfos(room), hostId: room.hostId || null };
    this.forEachConnection(room, (conn) => conn.send(message));
  }

  private broadcastPlayback(room: RoomRecord, flags: { force: boolean; sourceChanged: boolean }): void {
    const now = this.now();
    const message: ServerMessage = {
      type: 'room:playback',
      playback: { ...room.playback },
      source: room.source ? { ...room.source } : null,
      revision: room.revision,
      serverNow: now,
      force: flags.force,
      sourceChanged: flags.sourceChanged,
    };
    this.forEachConnection(room, (conn) => conn.send(message));
  }

  private forEachConnection(room: RoomRecord, fn: (conn: Connection) => void): void {
    for (const participant of room.participants.values()) {
      for (const conn of participant.connections) fn(conn);
    }
  }

  private sendError(conn: Connection, code: ErrorCode, message: string): void {
    conn.send({ type: 'room:error', code, message });
  }

  /** Для диагностики: сколько онлайн-участников в комнате. */
  onlineCount(roomId: string): number {
    const room = this.rooms.get(roomId);
    if (!room) return 0;
    let n = 0;
    for (const p of room.participants.values()) if (p.online) n += 1;
    return n;
  }

  /** Для тестов и диагностики: сырое состояние комнаты. */
  debugRoom(roomId: string): { revision: number; playback: PlaybackState; source: Source | null; hostId: string; hostOfflineSince: number | null } | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    return { revision: room.revision, playback: { ...room.playback }, source: room.source ? { ...room.source } : null, hostId: room.hostId, hostOfflineSince: room.hostOfflineSince };
  }
}
