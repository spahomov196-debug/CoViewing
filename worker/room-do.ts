/**
 * Durable Object одной комнаты. Имя объекта = roomId.
 * Состояние комнаты хранится в DO storage и переживает гибернацию между сообщениями;
 * WebSocket-соединения принимаются в режиме гибернации (ctx.acceptWebSocket).
 */
import { DurableObject } from 'cloudflare:workers';
import { MAX_MESSAGE_CHARS, parseClientMessage, type ClientMessage, type ErrorCode, type ServerMessage } from '../src/shared/protocol';
import type { WorkerEnv } from './env';
import { RoomCore, type RoomState } from './roomCore';

type Attachment = { participantId: string | null };
type Session = { participantId: string | null; windowStart: number; windowCount: number };

const STATE_KEY = 'state';
const MAX_MESSAGES_PER_SECOND = 60;

function num(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export class RoomDO extends DurableObject<WorkerEnv> {
  private core: RoomCore | null = null;
  private loaded = false;
  private readonly sessions = new Map<WebSocket, Session>();
  /** Сериализует обработчики: события DO могут пересекаться на await. */
  private tail: Promise<unknown> = Promise.resolve();

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private options() {
    return {
      hostGraceMs: num(this.env.HOST_GRACE_MS),
      emptyGraceMs: num(this.env.EMPTY_GRACE_MS),
      maxParticipants: num(this.env.MAX_PARTICIPANTS),
    };
  }

  /** Загружает состояние из storage (после первого запуска или пробуждения из гибернации). */
  private async load(): Promise<RoomCore | null> {
    if (this.loaded) return this.core;
    const state = await this.ctx.storage.get<RoomState>(STATE_KEY);
    if (!state) {
      this.core = null;
      this.loaded = true;
      return null;
    }
    const core = RoomCore.fromState(state, this.options());
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.participantId) core.rebind(att.participantId, ws);
    }
    this.core = core;
    this.loaded = true;
    return core;
  }

  private session(ws: WebSocket): Session {
    let s = this.sessions.get(ws);
    if (!s) {
      const att = ws.deserializeAttachment() as Attachment | null;
      s = { participantId: att?.participantId ?? null, windowStart: 0, windowCount: 0 };
      this.sessions.set(ws, s);
    }
    return s;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/__create' && request.method === 'POST') {
      return this.run(async () => {
        const existing = await this.ctx.storage.get<RoomState>(STATE_KEY);
        if (existing) return Response.json({ error: 'exists' }, { status: 409 });
        const roomId = url.searchParams.get('id') ?? '';
        const { core, hostToken } = await RoomCore.create(roomId, Date.now(), this.options());
        this.core = core;
        this.loaded = true;
        await this.persist(core);
        await this.scheduleAlarm(core);
        return Response.json({ roomId, hostToken });
      });
    }

    if (url.pathname === '/ws') {
      if ((request.headers.get('Upgrade') ?? '').toLowerCase() !== 'websocket') {
        return new Response('Upgrade Required', { status: 426 });
      }
      return this.run(async () => {
        await this.load();
        const pair = new WebSocketPair();
        const server = pair[1];
        server.serializeAttachment({ participantId: null } satisfies Attachment);
        this.ctx.acceptWebSocket(server);
        return new Response(null, { status: 101, webSocket: pair[0] } as unknown as ResponseInit);
      });
    }

    return Response.json({ error: 'not_found' }, { status: 404 });
  }

  /** Входящее сообщение от клиента (в т.ч. после пробуждения из гибернации). */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.run(async () => {
      const core = await this.load();
      const session = this.session(ws);
      const now = Date.now();

      if (typeof message !== 'string') {
        this.sendError(ws, 'bad_message', 'Ожидается текстовое JSON-сообщение');
        return;
      }
      if (message.length > MAX_MESSAGE_CHARS) {
        this.sendError(ws, 'bad_message', 'Слишком большое сообщение');
        return;
      }
      if (now - session.windowStart >= 1000) {
        session.windowStart = now;
        session.windowCount = 0;
      }
      session.windowCount += 1;
      if (session.windowCount > MAX_MESSAGES_PER_SECOND) {
        this.sendError(ws, 'rate_limited', 'Слишком много сообщений, сбавьте темп');
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(message);
      } catch {
        this.sendError(ws, 'bad_message', 'Некорректный JSON');
        return;
      }
      const result = parseClientMessage(parsed);
      if (!result.ok) {
        this.sendError(ws, result.code, result.message);
        return;
      }

      const msg: ClientMessage = result.value;
      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', t0: msg.t0, serverNow: Date.now() } satisfies ServerMessage));
        return;
      }
      if (msg.type === 'room:join') {
        if (session.participantId) {
          core?.disconnect(session.participantId, ws, now);
          session.participantId = null;
          ws.serializeAttachment({ participantId: null } satisfies Attachment);
        }
        if (!core) {
          this.sendError(ws, 'room_not_found', 'Комната не найдена или уже закрыта');
          await this.flush(null);
          return;
        }
        if (msg.roomId !== core.state.id) {
          // Соединение привязано к DO конкретной комнаты (?room=<id>): чужие join отклоняем.
          this.sendError(ws, 'room_not_found', 'Комната не найдена или уже закрыта');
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
        ws.serializeAttachment({ participantId: msg.participantId } satisfies Attachment);
        this.send(ws, { type: 'room:joined', participantId: msg.participantId, role: joined.role, snapshot: joined.snapshot, serverNow: joined.serverNow });
        core.announcePresence();
        await this.persist(core);
        await this.scheduleAlarm(core);
        await this.flush(core);
        return;
      }

      if (!session.participantId || !core) {
        if (!core) this.sendError(ws, 'room_not_found', 'Комната не найдена или уже закрыта');
        else this.sendError(ws, 'bad_message', 'Сначала войдите в комнату (room:join)');
        return;
      }

      const participantId = session.participantId;
      switch (msg.type) {
        case 'source:set':
          core.setSource(participantId, msg.url, ws, now);
          break;
        case 'playback:intent':
          core.intent(participantId, msg.action, msg.position, ws, now);
          break;
        case 'sync:request':
          core.requestSync(participantId, ws, now);
          break;
        case 'sync:force':
          core.force(participantId, msg.position, msg.playing, ws, now);
          break;
      }
      await this.persist(core);
      await this.flush(core);
    });
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    // По правилам Hibernation API серверный конец тоже нужно закрыть, иначе клиент ждёт таймаута.
    try {
      ws.close(code, reason);
    } catch {
      // уже закрыт
    }
    await this.run(async () => {
      const core = await this.load();
      const session = this.session(ws);
      if (core && session.participantId) {
        // После гибернации ws мог ещё не быть в наборе соединений — привязываем перед удалением.
        core.rebind(session.participantId, ws);
        core.disconnect(session.participantId, ws, Date.now());
        await this.persist(core);
        await this.scheduleAlarm(core);
        await this.flush(core);
      }
      this.sessions.delete(ws);
    });
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    // Вслед за ошибкой Cloudflare пришлёт webSocketClose — там и снимаем участника.
    try {
      ws.close(1011, 'socket error');
    } catch {
      // уже закрыт
    }
  }

  /** Срабатывает по alarm: закрывает комнату с истёкшим grace-периодом хоста или удаляет пустую. */
  async alarm(): Promise<void> {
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
      // Комната закрыта (host_timeout) или удалена как пустая: чистим хранилище и соединения.
      await this.flush(core);
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(1000, result === 'closed' ? 'room closed' : 'abandoned');
        } catch {
          // соединение уже закрыто
        }
      }
      this.sessions.clear();
      this.core = null;
      this.loaded = true;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }

  private async persist(core: RoomCore): Promise<void> {
    await this.ctx.storage.put(STATE_KEY, core.serialize());
  }

  private async scheduleAlarm(core: RoomCore): Promise<void> {
    const deadline = core.nextDeadline();
    if (deadline === null) {
      if ((await this.ctx.storage.getAlarm()) !== null) await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(deadline);
    }
  }

  private send(ws: WebSocket, message: ServerMessage): void {
    ws.send(JSON.stringify(message));
  }

  private sendError(ws: WebSocket, code: ErrorCode, message: string): void {
    this.send(ws, { type: 'room:error', code, message });
  }

  private async flush(core: RoomCore | null): Promise<void> {
    if (!core) return;
    for (const item of core.drain()) {
      const ws = item.conn as WebSocket;
      try {
        ws.send(JSON.stringify(item.message));
      } catch {
        // соединение закрылось — close-обработчик снимет участника
      }
      if (item.close) {
        try {
          ws.close(1000, 'closed');
        } catch {
          // ignore
        }
      }
    }
  }
}
