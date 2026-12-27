import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRutubeEmbedUrl, isRutubeOrigin, parseRutubeUrl } from '../src/shared/rutube';
import { classifyRutubeMessage, encodeRutubeCommand } from '../src/client/players/rutubeProtocol';

const ID = '0c0c6fc1eee8c2c40019f94b492124ee';

test('parseRutubeUrl: принимает ссылку на страницу видео', () => {
  assert.deepEqual(parseRutubeUrl(`https://rutube.ru/video/${ID}/`), { ok: true, videoId: ID });
  assert.deepEqual(parseRutubeUrl(`https://www.rutube.ru/video/${ID}`), { ok: true, videoId: ID });
  assert.deepEqual(parseRutubeUrl(`  http://rutube.ru/video/${ID}/?p=abc#t=10  `), { ok: true, videoId: ID });
  assert.deepEqual(parseRutubeUrl(`https://RUTUBE.RU/video/${ID}/`), { ok: true, videoId: ID });
  // Обрамляющий текст из «поделиться» не должен ломать разбор.
  assert.deepEqual(parseRutubeUrl(`https://rutube.ru/video/${ID.toUpperCase()}/`), { ok: true, videoId: ID });
});

test('parseRutubeUrl: принимает embed-ссылку, но отбрасывает её query-параметры', () => {
  assert.deepEqual(parseRutubeUrl(`https://rutube.ru/play/embed/${ID}?skinColor=7cb342&t=300`), { ok: true, videoId: ID });
  assert.equal(buildRutubeEmbedUrl(ID), `https://rutube.ru/play/embed/${ID}`);
});

test('parseRutubeUrl: отклоняет чужие домены, подделки и не-http схемы', () => {
  const bad = [
    `https://evil.example/?u=https://rutube.ru/video/${ID}`,
    `https://rutube.ru.evil.example/video/${ID}/`,
    `https://rutube.ru@evil.example/video/${ID}/`,
    `https://user:pass@rutube.ru/video/${ID}/`,
    `https://notrutube.ru/video/${ID}/`,
    `javascript:alert(1)//https://rutube.ru/video/${ID}`,
    `data:text/html,<iframe src="https://rutube.ru/play/embed/${ID}">`,
    `file:///C:/video.mp4`,
    `<iframe src="https://rutube.ru/play/embed/${ID}"></iframe>`,
    `https://rutube.ru:8443/video/${ID}/`,
  ];
  for (const raw of bad) {
    const result = parseRutubeUrl(raw);
    assert.equal(result.ok, false, `должна быть отклонена: ${raw}`);
    if (!result.ok) assert.ok(result.error.length > 0);
  }
});

test('parseRutubeUrl: отклоняет пустые, слишком длинные и не-строки', () => {
  for (const raw of ['', '   ', null, undefined, 42, {}, [], `https://rutube.ru/video/${'a'.repeat(32)}/?x=${'b'.repeat(2100)}`]) {
    assert.equal(parseRutubeUrl(raw).ok, false);
  }
});

test('parseRutubeUrl: только 32 hex-символа в video ID', () => {
  for (const id of ['abc', '0'.repeat(31), '0'.repeat(33), 'z'.repeat(32), '0'.repeat(31) + '-', '../../etc/passwd']) {
    const result = parseRutubeUrl(`https://rutube.ru/video/${id}/`);
    assert.equal(result.ok, false, `ID должен быть отклонён: ${id}`);
  }
  assert.equal(parseRutubeUrl(`https://rutube.ru/video/${'a1'.repeat(16)}`).ok, true);
});

test('parseRutubeUrl: служебные и приватные разделы Rutube не принимаются', () => {
  assert.equal(parseRutubeUrl('https://rutube.ru/video/private/').ok, false);
  assert.equal(parseRutubeUrl('https://rutube.ru/video/person/12345/').ok, false);
  assert.equal(parseRutubeUrl('https://rutube.ru/channel/12345/').ok, false);
  assert.equal(parseRutubeUrl('https://rutube.ru/play/embed/').ok, false);
});

test('buildRutubeEmbedUrl: не строит URL из некорректного ID', () => {
  assert.throws(() => buildRutubeEmbedUrl('not-an-id'));
  assert.throws(() => buildRutubeEmbedUrl(`${ID}/../evil`));
});

test('isRutubeOrigin: только точное совпадение origin', () => {
  assert.equal(isRutubeOrigin('https://rutube.ru'), true);
  for (const origin of ['http://rutube.ru', 'https://www.rutube.ru', 'https://rutube.ru.evil.example', 'https://evil.example', '']) {
    assert.equal(isRutubeOrigin(origin), false, origin);
  }
});

test('classifyRutubeMessage: события Embed API превращаются в нормализованные события', () => {
  assert.deepEqual(classifyRutubeMessage({ type: 'player:ready', data: { videoId: ID, playerId: 'video_frame' } }), { kind: 'ready', videoId: ID });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:changeState', data: { state: 'playing' } }), { kind: 'state', state: 'playing' });
  // Фактическое значение из потока Rutube — pause (не paused).
  assert.deepEqual(classifyRutubeMessage({ type: 'player:changeState', data: { state: 'pause' } }), { kind: 'state', state: 'paused' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:changeState', data: { state: 'paused' } }), { kind: 'state', state: 'paused' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:changeState', data: { state: 'advert' } }), { kind: 'state', state: 'advert' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:changeState', data: { state: 'buffering' } }), { kind: 'state', state: 'buffering' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:changeState', data: { state: 'seeking' } }), { kind: 'state', state: 'unknown' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:changeState', data: { state: 'stopped' } }), { kind: 'state', state: 'stopped' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:currentTime', data: { time: 61.25 } }), { kind: 'time', time: 61.25 });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:durationChange', data: { duration: 600 } }), { kind: 'duration', duration: 600 });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:rollState', data: { type: 'preroll5', state: 'play' } }), { kind: 'ad', state: 'play' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:rollState', data: { type: 'preroll5', state: 'complete' } }), { kind: 'ad', state: 'complete' });
  // Недокументированное событие Rutube: кнопка «Пропустить» появилась в ролике.
  assert.deepEqual(classifyRutubeMessage({ type: 'player:adSkippableStateChange', data: { aformat: 'preroll2', currentTime: 0.017 } }), { kind: 'ad-skippable' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:playComplete', data: {} }), { kind: 'ended' });
  assert.deepEqual(classifyRutubeMessage({ type: 'player:error', data: { message: 'boom' } }), { kind: 'error', message: 'boom' });
});

test('classifyRutubeMessage: строковый JSON принимается, мусор игнорируется', () => {
  assert.deepEqual(classifyRutubeMessage(JSON.stringify({ type: 'player:currentTime', data: { time: 5 } })), { kind: 'time', time: 5 });
  for (const junk of ['not json', '', 42, null, undefined, {}, { type: 42 }, { type: 'player:currentTime', data: { time: 'abc' } }, { type: 'player:currentTime', data: { time: NaN } }, { type: 'other' }]) {
    assert.equal(classifyRutubeMessage(junk).kind, 'ignore', `должно игнорироваться: ${String(junk)}`);
  }
});

test('encodeRutubeCommand: формат CommandJSON из документации Rutube', () => {
  assert.equal(encodeRutubeCommand('player:play', {}), '{"type":"player:play","data":{}}');
  assert.equal(encodeRutubeCommand('player:pause', {}), '{"type":"player:pause","data":{}}');
  assert.equal(encodeRutubeCommand('player:setCurrentTime', { time: 60 }), '{"type":"player:setCurrentTime","data":{"time":60}}');
  assert.equal(encodeRutubeCommand('player:skipAd', {}), '{"type":"player:skipAd","data":{}}');
});
