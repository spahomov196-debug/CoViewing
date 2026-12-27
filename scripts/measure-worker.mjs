// Замер задержек живого воркера: connect → joined → source:set → intent(play) → playback у гостя.
import { WebSocket } from 'ws';

const BASE = process.argv[2] ?? 'https://coviewing.spahomov196.workers.dev';
const t0 = performance.now();
const ms = () => `${Math.round(performance.now() - t0)}ms`;

const created = await fetch(`${BASE}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
const room = await created.json();
console.log(`${ms()} create ${room.roomId}`);

function connect(label, roomId) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws?room=${roomId}`);
    const messages = [];
    const t = performance.now();
    ws.on('open', () => {
      console.log(`${ms()} [${label}] open after ${Math.round(performance.now() - t)}ms`);
      resolve({
        ws,
        messages,
        waitFor(type) {
          const started = performance.now();
          return new Promise((res, rej) => {
            const tick = () => {
              const found = messages.find((m) => m.type === type);
              if (found) return res({ msg: found, took: Math.round(performance.now() - started) });
              if (performance.now() - started > 15000) return rej(new Error(`${label}: timeout ${type}`));
              setTimeout(tick, 5);
            };
            tick();
          });
        },
      });
    });
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      if (m.type !== 'pong') console.log(`${ms()} [${label}] <- ${m.type}${m.revision !== undefined ? ' rev' + m.revision : ''}${m.playback ? ' playing=' + m.playback.playing + ' pos=' + m.playback.position : ''}`);
      messages.push(m);
    });
    ws.on('close', (c) => console.log(`${ms()} [${label}] close code=${c}`));
    ws.on('error', (e) => console.log(`${ms()} [${label}] error ${e.message}`));
  });
}

const host = await connect('host', room.roomId);
const guest = await connect('guest', room.roomId);

host.ws.send(JSON.stringify({ type: 'room:join', roomId: room.roomId, participantId: 'host-measure-0001', nickname: 'Аня', hostToken: room.hostToken }));
console.log(`${ms()} host join -> ${(await host.waitFor('room:joined')).took}ms`);
guest.ws.send(JSON.stringify({ type: 'room:join', roomId: room.roomId, participantId: 'guest-measure-0001', nickname: 'Борис' }));
console.log(`${ms()} guest join -> ${(await guest.waitFor('room:joined')).took}ms`);
await new Promise((r) => setTimeout(r, 500));

for (const [label, payload] of [
  ['source:set', { type: 'source:set', url: 'https://rutube.ru/video/0c0c6fc1eee8c2c40019f94b492124ee/' }],
  ['play @5', { type: 'playback:intent', action: 'play', position: 5 }],
  ['pause @9.5', { type: 'playback:intent', action: 'pause', position: 9.5 }],
  ['seek @30', { type: 'playback:intent', action: 'seek', position: 30 }],
]) {
  guest.messages.length = 0;
  host.messages.length = 0;
  const s = performance.now();
  host.ws.send(JSON.stringify(payload));
  const g = await guest.waitFor('room:playback');
  const h = await host.waitFor('room:playback');
  console.log(`${ms()} ${label}: guest got in ${Math.round(performance.now() - s)}ms, host echo in ${Math.round(performance.now() - s)}ms (state playing=${g.msg.playback.playing} pos=${g.msg.playback.position})`);
}

const tClose = performance.now();
host.ws.close();
guest.ws.close();
await new Promise((r) => setTimeout(r, 1500));
console.log(`${ms()} closed (waited ${Math.round(performance.now() - tClose)}ms)`);
process.exit(0);
