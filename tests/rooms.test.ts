import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomStore, type Connection } from '../src/server/rooms';
import type { ServerMessage } from '../src/shared/protocol';

const VIDEO_ID = '0c0c6fc1eee8c2c40019f94b492124ee';
const URL = `https://rutube.ru/video/${VIDEO_ID}/`;

class FakeConnection implements Connection {
  readonly sent: ServerMessage[] = [];
  closed = false;
  send(message: ServerMessage): void {
    this.sent.push(message);
  }
  close(): void {
    this.closed = true;
  }
  lastType(type: ServerMessage['type']): ServerMessage | undefined {
    for (let i = this.sent.length - 1; i >= 0; i -= 1) {
      if (this.sent[i]?.type === type) return this.sent[i];
    }
    return undefined;
  }
  errors(): Extract<ServerMessage, { type: 'room:error' }>[] {
    return this.sent.filter((m): m is Extract<ServerMessage, { type: 'room:error' }> => m.type === 'room:error');
  }
}

function setup(options: { hostGraceMs?: number; emptyGraceMs?: number; maxParticipants?: number } = {}) {
  let now = 100_000;
  const store = new RoomStore({ now: () => now, hostGraceMs: options.hostGraceMs ?? 1000, emptyGraceMs: options.emptyGraceMs ?? 500, maxParticipants: options.maxParticipants, sweepIntervalMs: 60_000 });
  const created = store.createRoom();
  assert.ok(created);
  const hostConn = new FakeConnection();
  const joined = store.join(created.roomId, 'host-participant-1', 'Аня', created.hostToken, hostConn);
  assert.equal(joined.ok, true);
  // Как и WsHub после room:join: рассылаем presence всем в комнате.
  store.announcePresence(created.roomId);
  return {
    store,
    roomId: created.roomId,
    hostToken: created.hostToken,
    hostConn,
    hostJoined: joined.ok ? joined : null,
    advance(ms: number) {
      now += ms;
    },
    get now() {
      return now;
    },
  };
}

test('createRoom: уникальный roomId, hostToken не хранится в открытом виде', () => {
  const store = new RoomStore();
  const a = store.createRoom();
  const b = store.createRoom();
  assert.ok(a && b);
  assert.match(a.roomId, /^[A-Za-z0-9_-]{12}$/);
  assert.notEqual(a.roomId, b.roomId);
  assert.ok(a.hostToken.length >= 40);
  const room = store.getRoom(a.roomId);
  assert.ok(room);
  assert.notEqual(room.hostTokenHash, a.hostToken);
  assert.match(room.hostTokenHash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(room).includes(a.hostToken), 'сырой hostToken не должен присутствовать в записи комнаты');
});

test('snapshot участника не содержит hostToken и хеша', () => {
  const { store, roomId, hostToken, hostJoined } = setup();
  assert.ok(hostJoined);
  assert.equal(hostJoined.role, 'host');
  assert.equal(hostJoined.snapshot.hostId, 'host-participant-1');
  assert.equal(JSON.stringify(hostJoined).includes(hostToken), false);

  const joined = store.join(roomId, 'guest-participant-1', 'Борис', undefined, new FakeConnection());
  assert.equal(joined.ok, true);
  if (!joined.ok) return;
  const serialized = JSON.stringify(joined);
  assert.ok(!serialized.includes(hostToken));
  assert.ok(!serialized.includes('hostToken'));
  assert.ok(!serialized.includes('hostTokenHash'));
});

test('join: неверный hostToken не даёт роль хоста и не раскрывает комнату', () => {
  const { store, roomId } = setup();
  const conn = new FakeConnection();
  const result = store.join(roomId, 'intruder-participant', 'Злодей', 'wrong-token', conn);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'not_host');
  assert.equal(conn.sent.length, 0);
  assert.equal(store.onlineCount(roomId), 1);
});

test('join: чужой участник не может занять ID хоста без токена', () => {
  const { store, roomId } = setup();
  const result = store.join(roomId, 'host-participant-1', 'Подделка', undefined, new FakeConnection());
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'not_host');
});

test('join: несуществующая комната отклоняется', () => {
  const store = new RoomStore();
  const result = store.join('AAAAAAAAAAAA', 'guest-participant-1', 'Гость', undefined, new FakeConnection());
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'room_not_found');
});

test('управление: только хост может менять источник и воспроизведение', () => {
  const { store, roomId, hostConn } = setup();
  const guestConn = new FakeConnection();
  assert.equal(store.join(roomId, 'guest-participant-1', 'Борис', undefined, guestConn).ok, true);

  store.setSource(roomId, 'guest-participant-1', URL, guestConn);
  store.intent(roomId, 'guest-participant-1', 'play', 10, guestConn);
  store.force(roomId, 'guest-participant-1', 10, true, guestConn);
  assert.deepEqual(guestConn.errors().map((e) => e.code), ['not_host', 'not_host', 'not_host']);
  assert.equal(store.debugRoom(roomId)?.revision, 0);
  assert.equal(store.debugRoom(roomId)?.source, null);

  store.setSource(roomId, 'host-participant-1', URL, hostConn);
  const room = store.debugRoom(roomId);
  assert.equal(room?.revision, 1);
  assert.deepEqual(room?.source, { provider: 'rutube', videoId: VIDEO_ID });
  assert.equal(hostConn.errors().length, 0);
});

test('setSource: невалидная ссылка отклоняется, состояние не меняется', () => {
  const { store, roomId, hostConn } = setup();
  store.setSource(roomId, 'host-participant-1', 'https://evil.example/embed/123', hostConn);
  const errors = hostConn.errors();
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.code, 'invalid_source');
  assert.equal(store.debugRoom(roomId)?.revision, 0);
  assert.equal(store.debugRoom(roomId)?.source, null);
});

test('setSource: смена видео сбрасывает позицию и ставит паузу, revision растёт', () => {
  const { store, roomId, hostConn, advance } = setup();
  store.setSource(roomId, 'host-participant-1', URL, hostConn);
  store.intent(roomId, 'host-participant-1', 'play', 30, hostConn);
  advance(1000);
  assert.equal(store.debugRoom(roomId)?.playback.playing, true);
  assert.equal(store.debugRoom(roomId)?.playback.position, 30);

  const other = `https://rutube.ru/play/embed/${'b'.repeat(32)}`;
  store.setSource(roomId, 'host-participant-1', other, hostConn);
  const room = store.debugRoom(roomId);
  assert.equal(room?.revision, 3);
  assert.deepEqual(room?.source, { provider: 'rutube', videoId: 'b'.repeat(32) });
  assert.equal(room?.playback.playing, false);
  assert.equal(room?.playback.position, 0);
  const last = hostConn.lastType('room:playback');
  assert.ok(last && last.type === 'room:playback');
  assert.equal(last.sourceChanged, true);
  assert.equal(last.force, true);
});

test('intent: play/pause/seek рассылаются всем, revision инкрементируется, чужие поля игнорируются', () => {
  const { store, roomId, hostConn, advance } = setup();
  const guestConn = new FakeConnection();
  store.join(roomId, 'guest-participant-1', 'Борис', undefined, guestConn);
  store.announcePresence(roomId);
  store.intent(roomId, 'host-participant-1', 'play', 10, hostConn);
  assert.equal(hostConn.errors()[0]?.code, 'no_source');

  store.setSource(roomId, 'host-participant-1', URL, hostConn);
  const guestSentBefore = guestConn.sent.length;
  store.intent(roomId, 'host-participant-1', 'play', 12, hostConn);
  advance(2000);
  store.intent(roomId, 'host-participant-1', 'seek', 100, hostConn);
  advance(500);
  store.intent(roomId, 'host-participant-1', 'pause', 101.5, hostConn);

  const room = store.debugRoom(roomId);
  assert.equal(room?.revision, 4);
  assert.deepEqual(room?.playback, { position: 101.5, playing: false, rate: 1, updatedAt: 102_500 + 0 });

  const playbacks = guestConn.sent.slice(guestSentBefore).filter((m): m is Extract<ServerMessage, { type: 'room:playback' }> => m.type === 'room:playback');
  assert.deepEqual(playbacks.map((m) => m.revision), [2, 3, 4]);
  assert.deepEqual(playbacks.map((m) => m.force), [false, false, false]);
  assert.deepEqual(playbacks.map((m) => m.sourceChanged), [false, false, false]);
  assert.deepEqual(playbacks.map((m) => m.playback.playing), [true, true, false]);
  // Хост получает те же широковещательные сообщения.
  const hostPlaybacks = hostConn.sent.filter((m): m is Extract<ServerMessage, { type: 'room:playback' }> => m.type === 'room:playback');
  assert.equal(hostPlaybacks.at(-1)?.revision, 4);
});

test('sync:request возвращает свежий snapshot только запросившему', () => {
  const { store, roomId, hostConn } = setup();
  const guestConn = new FakeConnection();
  store.join(roomId, 'guest-participant-1', 'Борис', undefined, guestConn);
  store.setSource(roomId, 'host-participant-1', URL, hostConn);
  store.intent(roomId, 'host-participant-1', 'play', 50, hostConn);

  const hostCountBefore = hostConn.sent.length;
  guestConn.sent.length = 0;
  store.requestSync(roomId, 'guest-participant-1', guestConn);
  assert.equal(hostConn.sent.length, hostCountBefore, 'хост не должен получать чужой snapshot');
  const snapshot = guestConn.sent[0];
  assert.ok(snapshot && snapshot.type === 'room:snapshot');
  assert.equal(snapshot.snapshot.revision, 2);
  assert.equal(snapshot.snapshot.playback.position, 50);
  assert.equal(snapshot.snapshot.playback.playing, true);
  assert.equal(snapshot.serverNow, 100_000);
});

test('sync:force рассылает состояние хоста принудительно', () => {
  const { store, roomId, hostConn, advance } = setup();
  const guestConn = new FakeConnection();
  store.join(roomId, 'guest-participant-1', 'Борис', undefined, guestConn);
  store.setSource(roomId, 'host-participant-1', URL, hostConn);
  guestConn.sent.length = 0;
  advance(1500);
  store.force(roomId, 'host-participant-1', 77.25, true, hostConn);
  const broadcast = guestConn.sent.find((m): m is Extract<ServerMessage, { type: 'room:playback' }> => m.type === 'room:playback');
  assert.ok(broadcast);
  assert.equal(broadcast.force, true);
  assert.equal(broadcast.sourceChanged, false);
  assert.equal(broadcast.revision, 2);
  assert.deepEqual(broadcast.playback, { position: 77.25, playing: true, rate: 1, updatedAt: 101_500 });
});

test('presence: вход и выход участников рассылаются всем, хост помечается офлайн при обрыве', () => {
  const { store, roomId, hostConn } = setup();
  const guestConn = new FakeConnection();
  store.join(roomId, 'guest-participant-1', 'Борис', undefined, guestConn);
  store.announcePresence(roomId);
  const presence = hostConn.lastType('room:presence');
  assert.ok(presence && presence.type === 'room:presence');
  assert.equal(presence.participants.length, 2);
  assert.equal(presence.hostId, 'host-participant-1');
  assert.deepEqual(presence.participants.map((p) => [p.nickname, p.role, p.online]), [['Аня', 'host', true], ['Борис', 'guest', true]]);

  store.disconnect(roomId, 'guest-participant-1', guestConn);
  const afterLeave = hostConn.lastType('room:presence');
  assert.ok(afterLeave && afterLeave.type === 'room:presence');
  assert.equal(afterLeave.participants.find((p) => p.id === 'guest-participant-1')?.online, false);

  // Гость возвращается, чтобы получить рассылку presence, когда уйдёт хост.
  const guestAgain = new FakeConnection();
  assert.equal(store.join(roomId, 'guest-participant-1', 'Борис', undefined, guestAgain).ok, true);
  store.announcePresence(roomId);
  guestAgain.sent.length = 0;
  store.disconnect(roomId, 'host-participant-1', hostConn);
  const afterHostLeave = guestAgain.lastType('room:presence');
  assert.ok(afterHostLeave && afterHostLeave.type === 'room:presence');
  assert.equal(afterHostLeave.participants.find((p) => p.id === 'host-participant-1')?.online, false);
  assert.notEqual(store.debugRoom(roomId)?.hostOfflineSince, null);
});

test('хост переподключается с тем же токеном и сохраняет состояние', () => {
  const { store, roomId, hostToken, hostConn, advance } = setup();
  store.setSource(roomId, 'host-participant-1', URL, hostConn);
  store.intent(roomId, 'host-participant-1', 'play', 20, hostConn);
  store.disconnect(roomId, 'host-participant-1', hostConn);
  advance(300);
  const again = new FakeConnection();
  const result = store.join(roomId, 'host-participant-1', 'Аня', hostToken, again);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.role, 'host');
  assert.equal(result.snapshot.revision, 2);
  assert.equal(result.snapshot.playback.position, 20);
  assert.equal(store.debugRoom(roomId)?.hostOfflineSince, null);
});

test('хост, не вернувшийся за grace-период, закрывает комнату; вернувшийся вовремя — нет', () => {
  const { store, roomId, hostToken, hostConn, advance } = setup({ hostGraceMs: 1000, emptyGraceMs: 500 });
  const guestConn = new FakeConnection();
  store.join(roomId, 'guest-participant-1', 'Борис', undefined, guestConn);

  store.disconnect(roomId, 'host-participant-1', hostConn);
  advance(700);
  store.sweep();
  assert.ok(store.getRoom(roomId), 'комната ещё жива до истечения grace');

  const back = new FakeConnection();
  assert.equal(store.join(roomId, 'host-participant-1', 'Аня', hostToken, back).ok, true);
  advance(5000);
  store.sweep();
  assert.ok(store.getRoom(roomId), 'вернувшийся хост отменяет закрытие');

  store.disconnect(roomId, 'host-participant-1', back);
  advance(1000);
  store.sweep();
  assert.equal(store.getRoom(roomId), undefined);
  assert.equal(guestConn.lastType('room:closed')?.type, 'room:closed');
  assert.equal(guestConn.closed, true);
  const closed = guestConn.lastType('room:closed');
  assert.ok(closed && closed.type === 'room:closed');
  assert.equal(closed.reason, 'host_timeout');
});

test('пустая комната удаляется после emptyGrace, не дожидаясь хоста', () => {
  const { store, roomId, hostConn, advance } = setup({ hostGraceMs: 100_000, emptyGraceMs: 500 });
  store.disconnect(roomId, 'host-participant-1', hostConn);
  advance(499);
  store.sweep();
  assert.ok(store.getRoom(roomId));
  advance(2);
  store.sweep();
  assert.equal(store.getRoom(roomId), undefined);
  assert.equal(store.size, 0);
});

test('лимит участников: сверх лимита — room_full', () => {
  const { store, roomId } = setup({ maxParticipants: 2 });
  assert.equal(store.join(roomId, 'guest-participant-1', 'Борис', undefined, new FakeConnection()).ok, true);
  const third = store.join(roomId, 'guest-participant-2', 'Вера', undefined, new FakeConnection());
  assert.equal(third.ok, false);
  if (!third.ok) assert.equal(third.code, 'room_full');
  // Повторный вход того же участника (переподключение) лимит не расходует.
  assert.equal(store.join(roomId, 'guest-participant-1', 'Борис', undefined, new FakeConnection()).ok, true);
});

test('возврат создателя с hostToken из новой вкладки: старый участник остаётся гостем', () => {
  const { store, roomId, hostToken, hostConn } = setup();
  store.setSource(roomId, 'host-participant-1', URL, hostConn);
  store.intent(roomId, 'host-participant-1', 'play', 15, hostConn);

  const newHostConn = new FakeConnection();
  hostConn.sent.length = 0;
  const result = store.join(roomId, 'new-host-participant', 'Аня', hostToken, newHostConn);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  store.announcePresence(roomId);
  assert.equal(result.role, 'host');
  assert.equal(result.snapshot.hostId, 'new-host-participant');
  assert.equal(result.snapshot.revision, 2, 'состояние воспроизведения сохраняется при смене вкладки');
  // Старая вкладка уже получила presence с новой ролью.
  const presence = hostConn.lastType('room:presence');
  assert.ok(presence && presence.type === 'room:presence');
  assert.equal(presence.participants.find((p) => p.id === 'host-participant-1')?.role, 'guest');
  assert.equal(presence.participants.find((p) => p.id === 'new-host-participant')?.role, 'host');
  hostConn.sent.length = 0;

  // Старая вкладка больше не хост: её намерения отклоняются.
  store.intent(roomId, 'host-participant-1', 'pause', 0, hostConn);
  const err = hostConn.lastType('room:error');
  assert.ok(err && err.type === 'room:error' && err.code === 'not_host');

  // Новая вкладка управляет комнатой.
  store.intent(roomId, 'new-host-participant', 'pause', 16, newHostConn);
  assert.equal(store.debugRoom(roomId)?.playback.playing, false);
});

test('join с некорректным roomId/participantId отклоняется на уровне протокола (parseClientMessage)', async () => {
  const { parseClientMessage } = await import('../src/shared/protocol');
  for (const bad of [
    { type: 'room:join', roomId: 'short', participantId: 'guest-participant-1', nickname: 'A' },
    { type: 'room:join', roomId: 'AAAAAAAAAAAA', participantId: 'x', nickname: 'A' },
    { type: 'room:join', roomId: 'AAAAAAAAAAAA', participantId: 'guest-participant-1', nickname: '   ' },
    { type: 'room:join', roomId: 'AAAAAAAAAAAA', participantId: 'guest-participant-1', nickname: 'x'.repeat(25) },
    { type: 'room:join', roomId: 'AAAAAAAAAAAA', participantId: 'guest-participant-1', nickname: 'A', hostToken: 123 },
    { type: 'playback:intent', action: 'stop', position: 1 },
    { type: 'playback:intent', action: 'seek', position: '1' },
    { type: 'playback:intent', action: 'seek', position: Infinity },
    { type: 'sync:force', position: 1, playing: 'yes' },
    { type: 'unknown:message' },
    null,
    [],
  ]) {
    assert.equal(parseClientMessage(bad).ok, false, JSON.stringify(bad));
  }
  const ok = parseClientMessage({ type: 'room:join', roomId: 'AAAAAAAAAAAA', participantId: 'guest-participant-1', nickname: '  Бо\u0000рис  ', hostToken: 'tok' });
  assert.equal(ok.ok, true);
  if (ok.ok && ok.value.type === 'room:join') {
    assert.equal(ok.value.nickname, 'Бо рис');
    assert.equal(ok.value.hostToken, 'tok');
  }
});
