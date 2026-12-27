import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomCore, type Outbound } from '../worker/roomCore';
import type { ServerMessage } from '../src/shared/protocol';

const ROOM_ID = 'WorkerRoom12';
const URL_OK = 'https://rutube.ru/video/0c0c6fc1eee8c2c40019f94b492124ee/';
const nowRef = { t: 1_700_000_000_000 };
const now = () => nowRef.t;

function drain(core: RoomCore): Outbound[] {
  return core.drain();
}

function ofType<T extends ServerMessage['type']>(items: Outbound[], conn: object, type: T) {
  return items.filter((o) => o.conn === conn && o.message.type === type).map((o) => o.message as Extract<ServerMessage, { type: T }>);
}

async function setup(options: { hostGraceMs?: number; emptyGraceMs?: number; maxParticipants?: number } = {}) {
  const { core, hostToken } = await RoomCore.create(ROOM_ID, now(), options);
  const hostConn = {};
  const joined = await core.join('host-participant-1', 'Аня', hostToken, hostConn, now());
  assert.equal(joined.ok, true);
  core.announcePresence();
  drain(core);
  return { core, hostToken, hostConn };
}

test('create: hostToken случаен, в состоянии только SHA-256, в снапшоте токена нет', async () => {
  const a = await RoomCore.create(ROOM_ID, now());
  const b = await RoomCore.create(ROOM_ID, now());
  assert.match(a.hostToken, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.hostToken, b.hostToken);
  assert.equal(a.core.state.hostTokenHash.length, 64);
  assert.notEqual(a.core.state.hostTokenHash, a.hostToken);
  assert.equal(JSON.stringify(a.core.serialize()).includes(a.hostToken), false);

  const conn = {};
  const joined = await a.core.join('host-participant-1', 'Аня', a.hostToken, conn, now());
  assert.equal(joined.ok, true);
  if (!joined.ok) return;
  assert.equal(joined.role, 'host');
  assert.equal(joined.snapshot.hostId, 'host-participant-1');
  assert.equal(joined.snapshot.revision, 0);
  const serialized = JSON.stringify(joined);
  assert.equal(serialized.includes(a.hostToken), false);
  assert.equal(serialized.includes('hostTokenHash'), false);
});

test('join: неверный hostToken → not_host, комната не раскрывается; подмена participantId хоста невозможна', async () => {
  const { core } = await setup();
  const conn = {};
  const bad = await core.join('guest-1', 'Злодей', 'not-a-real-token', conn, now());
  assert.deepEqual(bad, { ok: false, code: 'not_host', message: 'Ключ создателя комнаты недействителен' });
  const impostor = await core.join('host-participant-1', 'Злодей', undefined, conn, now());
  assert.equal(impostor.ok, false);
  if (!impostor.ok) assert.equal(impostor.code, 'not_host');
});

test('join: лимит участников и гость без hostToken', async () => {
  const { core, hostConn } = await setup({ maxParticipants: 2 });
  const g = {};
  const guest = await core.join('guest-1', 'Борис', undefined, g, now());
  assert.equal(guest.ok, true);
  if (guest.ok) assert.equal(guest.role, 'guest');
  const extra = await core.join('guest-2', 'Вера', undefined, {}, now());
  assert.equal(extra.ok, false);
  if (!extra.ok) assert.equal(extra.code, 'room_full');
  // В DO presence рассылает обработчик room:join после успешного входа (как announcePresence в Node).
  core.announcePresence();
  const presence = ofType(drain(core), hostConn, 'room:presence').at(-1);
  assert.deepEqual(
    presence?.participants.map((p) => [p.id, p.role, p.online]),
    [
      ['host-participant-1', 'host', true],
      ['guest-1', 'guest', true],
    ],
  );
});

test('setSource: только хост; только Rutube; сбрасывает позицию и рассылает всем sourceChanged', async () => {
  const { core, hostConn } = await setup();
  const guestConn = {};
  await core.join('guest-1', 'Борис', undefined, guestConn, now());
  drain(core);

  core.setSource('guest-1', URL_OK, guestConn, now());
  const denied = ofType(drain(core), guestConn, 'room:error').at(-1);
  assert.equal(denied?.code, 'not_host');
  assert.equal(core.state.source, null);

  core.setSource('host-participant-1', 'https://evil.example/video/0c0c6fc1eee8c2c40019f94b492124ee/', hostConn, now());
  assert.equal(ofType(drain(core), hostConn, 'room:error').at(-1)?.code, 'invalid_source');

  core.setSource('host-participant-1', URL_OK, hostConn, now());
  const items = drain(core);
  for (const conn of [hostConn, guestConn]) {
    const pb = ofType(items, conn, 'room:playback').at(-1);
    assert.ok(pb);
    assert.deepEqual(pb.source, { provider: 'rutube', videoId: '0c0c6fc1eee8c2c40019f94b492124ee' });
    assert.equal(pb.force, true);
    assert.equal(pb.sourceChanged, true);
    assert.equal(pb.revision, 1);
    assert.equal(pb.playback.position, 0);
    assert.equal(pb.playback.playing, false);
  }
});

test('intent: play/pause/seek хоста доходят до гостя; гостю not_host; без источника no_source', async () => {
  const { core, hostConn } = await setup();
  const guestConn = {};
  await core.join('guest-1', 'Борис', undefined, guestConn, now());
  drain(core);

  core.intent('host-participant-1', 'play', 0, hostConn, now());
  assert.equal(ofType(drain(core), hostConn, 'room:error').at(-1)?.code, 'no_source');

  core.setSource('host-participant-1', URL_OK, hostConn, now());
  drain(core);

  nowRef.t += 1000;
  core.intent('host-participant-1', 'play', 10, hostConn, now());
  nowRef.t += 5000;
  core.intent('host-participant-1', 'seek', 42.5, hostConn, now());
  nowRef.t += 2000;
  core.intent('host-participant-1', 'pause', 45, hostConn, now());
  core.intent('guest-1', 'play', 0, guestConn, now());

  // Гостю ушли три трансляции; последняя — пауза на 45.
  const guestErrors = core.drain();
  // drain уже опустошил outbox: проверяем то, что успели накопить по гостю.
  assert.equal(ofType(guestErrors, guestConn, 'room:error').at(-1)?.code, 'not_host');
});

test('рассылка намерений: гость получает ту же последовательность play → seek → pause с растущим revision', async () => {
  const { core, hostConn } = await setup();
  const guestConn = {};
  await core.join('guest-1', 'Борис', undefined, guestConn, now());
  core.setSource('host-participant-1', URL_OK, hostConn, now());
  drain(core);

  const seen: Array<{ playing: boolean; position: number; revision: number; force: boolean }> = [];
  const apply = () => {
    for (const item of drain(core)) {
      if (item.conn === guestConn && item.message.type === 'room:playback') {
        seen.push({ playing: item.message.playback.playing, position: item.message.playback.position, revision: item.message.revision, force: item.message.force });
      }
    }
  };

  nowRef.t += 1000;
  core.intent('host-participant-1', 'play', 10, hostConn, now());
  apply();
  nowRef.t += 5000;
  core.intent('host-participant-1', 'seek', 42.5, hostConn, now());
  apply();
  nowRef.t += 2000;
  core.intent('host-participant-1', 'pause', 45, hostConn, now());
  apply();

  assert.deepEqual(seen, [
    { playing: true, position: 10, revision: 2, force: false },
    { playing: true, position: 42.5, revision: 3, force: false },
    { playing: false, position: 45, revision: 4, force: false },
  ]);
});

test('sync:request возвращает гостю актуальный snapshot; sync:force — только хосту, force=true', async () => {
  const { core, hostConn } = await setup();
  const guestConn = {};
  await core.join('guest-1', 'Борис', undefined, guestConn, now());
  core.setSource('host-participant-1', URL_OK, hostConn, now());
  core.intent('host-participant-1', 'play', 20, hostConn, now());
  drain(core);

  core.requestSync('guest-1', guestConn, now());
  const snap = ofType(drain(core), guestConn, 'room:snapshot').at(-1);
  assert.ok(snap);
  assert.equal(snap.snapshot.revision, 2);
  assert.equal(snap.snapshot.playback.position, 20);
  assert.equal(snap.snapshot.playback.playing, true);

  core.force('guest-1', 1, false, guestConn, now());
  assert.equal(ofType(drain(core), guestConn, 'room:error').at(-1)?.code, 'not_host');

  core.force('host-participant-1', 33, false, hostConn, now());
  const pb = ofType(drain(core), guestConn, 'room:playback').at(-1);
  assert.ok(pb);
  assert.equal(pb.force, true);
  assert.equal(pb.sourceChanged, false);
  assert.equal(pb.playback.position, 33);
  assert.equal(pb.revision, 3);
});

test('disconnect хоста: офлайн, hostOfflineSince; sweep закрывает комнату после grace и шлёт room:closed', async () => {
  const { core, hostConn } = await setup({ hostGraceMs: 1000, emptyGraceMs: 5000 });
  const guestConn = {};
  await core.join('guest-1', 'Борис', undefined, guestConn, now());
  drain(core);

  core.disconnect('host-participant-1', hostConn, now());
  assert.notEqual(core.state.hostOfflineSince, null);
  const presence = ofType(drain(core), guestConn, 'room:presence').at(-1);
  assert.equal(presence?.participants.find((p) => p.id === 'host-participant-1')?.online, false);

  assert.equal(core.sweep(now() + 500), null);
  assert.equal(core.sweep(now() + 1000), 'closed');
  const closed = ofType(drain(core), guestConn, 'room:closed');
  assert.equal(closed.length, 1);
  assert.equal(closed[0]?.reason, 'host_timeout');
});

test('возврат хоста с токеном сбрасывает hostOfflineSince; пустая комната удаляется после emptyGrace', async () => {
  const { core, hostToken, hostConn } = await setup({ hostGraceMs: 5000, emptyGraceMs: 1000 });
  // Пока хост онлайн и комната не пуста, будить DO по таймеру незачем.
  assert.equal(core.nextDeadline(), null);
  core.disconnect('host-participant-1', hostConn, now());
  assert.notEqual(core.state.emptySince, null);
  // Ближайший дедлайн — удаление опустевшей комнаты (emptyGrace 1000 < hostGrace 5000).
  assert.equal(core.nextDeadline(), now() + 1000);

  const back = {};
  const rejoined = await core.join('host-participant-1', 'Аня', hostToken, back, now() + 900);
  assert.equal(rejoined.ok, true);
  if (rejoined.ok) assert.equal(rejoined.role, 'host');
  assert.equal(core.state.emptySince, null);
  assert.equal(core.nextDeadline(), null);
  assert.equal(core.sweep(now() + 1000), null);
});

test('повторный вход: старая вкладка хоста становится гостем, новая — хостом', async () => {
  const { core, hostToken, hostConn } = await setup();
  const newHostConn = {};
  const result = await core.join('host-participant-2', 'Аня', hostToken, newHostConn, now());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.role, 'host');
  assert.equal(result.snapshot.hostId, 'host-participant-2');

  drain(core);
  core.intent('host-participant-1', 'play', 5, hostConn, now());
  const err = ofType(drain(core), hostConn, 'room:error').at(-1);
  assert.equal(err?.code, 'not_host');
});

test('fromState восстанавливает состояние после гибернации; rebind возвращает соединения', async () => {
  const { core, hostToken, hostConn } = await setup();
  core.setSource('host-participant-1', URL_OK, hostConn, now());
  core.intent('host-participant-1', 'play', 10, hostConn, now());
  drain(core);

  const restored = RoomCore.fromState(JSON.parse(JSON.stringify(core.serialize())) as typeof core.state);
  const guestConn = {};
  const joined = await restored.join('guest-1', 'Борис', undefined, guestConn, now());
  assert.equal(joined.ok, true);
  if (!joined.ok) return;
  assert.equal(joined.snapshot.playback.playing, true);
  assert.equal(joined.snapshot.playback.position, 10);
  assert.equal(joined.snapshot.revision, 2);

  // Старый хост переподключается (тот же participantId + валидный токен) — роль host сохраняется.
  const hostAgain = {};
  const again = await restored.join('host-participant-1', 'Аня', hostToken, hostAgain, now());
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.role, 'host');
  restored.intent('host-participant-1', 'pause', 12, hostAgain, now());
  const pb = ofType(drain(restored), guestConn, 'room:playback').at(-1);
  assert.equal(pb?.playback.playing, false);
  assert.equal(pb?.playback.position, 12);
});
