import './styles.css';
import { ROOM_ID_PATTERN } from '../shared/protocol';
import { apiUrl, basePath, roomUrl, routePath, wsUrl } from './config';
import { RoomSocket } from './net/socket';
import { RutubeAdapter } from './players/RutubeAdapter';
import { RoomController, type RoomViewState } from './room/RoomController';
import type { SyncSnapshot } from './room/SyncEngine';
import { session } from './session';
import { renderHome } from './ui/HomeView';
import { createRoomView } from './ui/RoomView';

const root = document.getElementById('app');
if (!root) throw new Error('Не найден #app');
const rootEl: HTMLElement = root;

let activeController: RoomController | null = null;

function disposeRoom(): void {
  if (activeController) {
    activeController.destroy();
    activeController = null;
  }
}

function navigate(path: string): void {
  // path — логический маршрут приложения ('/room/<id>'); в URL добавляется базовый префикс.
  window.history.pushState({}, '', `${basePath()}${path.replace(/^\/+/, '')}`);
  route();
}

function route(): void {
  disposeRoom();
  // GitHub Pages: 404.html перенаправляет сюда как /<base>/?p=room/<id>.
  // Восстанавливаем исторический адрес /<base>/room/<id>, чтобы ссылка в строке была прежней.
  const params = new URLSearchParams(window.location.search);
  const redirected = params.get('p');
  if (redirected !== null && window.location.pathname === basePath()) {
    params.delete('p');
    const query = params.toString();
    const target = `${basePath()}${redirected.replace(/^\/+/, '')}${query ? `?${query}` : ''}`;
    window.history.replaceState({}, '', target);
  }
  const path = routePath(window.location.pathname);
  const roomMatch = /^\/room\/([^/]+)\/?$/.exec(path);
  if (roomMatch) {
    const roomId = roomMatch[1] as string;
    if (!ROOM_ID_PATTERN.test(roomId)) {
      renderNotFound(rootEl, 'Некорректный ID комнаты');
      return;
    }
    if (session.nickname().length === 0) {
      // Ссылка-приглашение открыта впервые: сначала спрашиваем ник, ID комнаты уже подставлен.
      renderHome(rootEl, {
        initialRoomId: roomId,
        onCreate: async () => {
          throw new Error('У вас уже есть ссылка-приглашение — войдите в комнату');
        },
        onJoin: async (id, nickname) => {
          session.setNickname(nickname);
          navigate(`/room/${id}`);
        },
      });
      (document.getElementById('nickname') as HTMLInputElement | null)?.focus();
      return;
    }
    renderRoom(rootEl, roomId);
    return;
  }
  renderHome(rootEl, {
    onCreate: async (nickname) => {
      const response = await fetch(apiUrl('/api/rooms'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!response.ok) throw new Error(`Сервер не создал комнату (HTTP ${response.status})`);
      const data = (await response.json()) as { roomId?: unknown; hostToken?: unknown };
      if (typeof data.roomId !== 'string' || typeof data.hostToken !== 'string' || !ROOM_ID_PATTERN.test(data.roomId)) {
        throw new Error('Сервер вернул некорректный ответ');
      }
      // hostToken остаётся только в sessionStorage этой вкладки и не попадает в URL.
      session.setHostToken(data.roomId, data.hostToken);
      session.setNickname(nickname);
      navigate(`/room/${data.roomId}`);
    },
    onJoin: async (roomId, nickname) => {
      session.setNickname(nickname);
      navigate(`/room/${roomId}`);
    },
  });
}

function renderNotFound(target: HTMLElement, text: string): void {
  target.replaceChildren();
  const main = document.createElement('main');
  main.className = 'home';
  const h1 = document.createElement('h1');
  h1.textContent = text;
  const link = document.createElement('a');
  link.href = basePath();
  link.textContent = 'На главную';
  main.append(h1, link);
  target.append(main);
}

function formatTime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function renderRoom(target: HTMLElement, roomId: string): void {
  const nickname = session.nickname();
  const inviteLink = roomUrl(window.location.origin, roomId);
  let diagnosticsText = '';
  let controller: RoomController;

  const view = createRoomView(target, {
    onInviteLink: () => inviteLink,
    onSetSource: (url) => controller.setSource(url),
    onPickSearchResult: (videoId) => controller.playSearchResult(videoId),
    onSync: () => controller.syncNow(),
    onAdSkipChange: (enabled) => {
      // Локальная настройка устройства: переживает перезагрузку страницы, в комнату не отправляется.
      session.setAdSkipEnabled(enabled);
      controller.setAdSkipEnabled(enabled);
    },
  });

  const onDiagnostics = (snapshot: SyncSnapshot): void => {
    const drift = snapshot.drift;
    const sign = drift === null || drift <= 0 ? '' : '+';
    const next = `цель ${formatTime(snapshot.target)} · плеер ${formatTime(snapshot.local)} · дрейф ${drift === null ? '—' : `${sign}${drift.toFixed(2)} с`}${snapshot.blocked ? ' · реклама' : ''}`;
    if (next === diagnosticsText) return;
    diagnosticsText = next;
    const node = document.getElementById('sync-diagnostics');
    if (node) node.textContent = diagnosticsText;
  };

  controller = new RoomController({
    roomId,
    nickname,
    participantId: session.participantId(roomId),
    hostToken: session.hostToken(roomId),
    adSkipEnabled: session.adSkipEnabled(),
    createSocket: (handlers) => new RoomSocket(wsUrl(window.location, roomId), handlers),
    createAdapter: () => new RutubeAdapter(),
    onChange: (state: RoomViewState) => {
      view.render(state, diagnosticsText);
      if (state.status === 'joined') controller.attachPlayerContainer(view.playerContainer);
    },
    onDiagnostics,
  });
  activeController = controller;
  controller.start();
}

window.addEventListener('popstate', route);
route();
