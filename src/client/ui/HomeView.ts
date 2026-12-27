import { NICKNAME_MAX, normalizeNickname } from '../../shared/protocol';
import { session } from '../session';
import { el } from './dom';

export type HomeHandlers = {
  onCreate(nickname: string): Promise<void>;
  onJoin(roomId: string, nickname: string): Promise<void>;
  initialRoomId?: string;
};

export function renderHome(root: HTMLElement, handlers: HomeHandlers): void {
  const savedNickname = session.nickname();
  const nicknameInput = el('input', {
    id: 'nickname',
    name: 'nickname',
    type: 'text',
    maxlength: NICKNAME_MAX,
    autocomplete: 'off',
    placeholder: 'Например, Аня',
    value: savedNickname,
    required: true,
  }) as HTMLInputElement;

  const roomInput = el('input', {
    id: 'room-id',
    name: 'roomId',
    type: 'text',
    autocomplete: 'off',
    placeholder: 'ID комнаты или ссылка-приглашение',
    value: handlers.initialRoomId ?? '',
  }) as HTMLInputElement;

  const error = el('p', { class: 'form-error', role: 'alert' });
  const createButton = el('button', { type: 'submit', class: 'primary', id: 'create-room' }, 'Создать комнату') as HTMLButtonElement;
  const joinButton = el('button', { type: 'submit', class: 'secondary', id: 'join-room' }, 'Войти в комнату') as HTMLButtonElement;

  let busy = false;
  const setError = (text: string) => {
    error.textContent = text;
  };
  const setBusy = (value: boolean) => {
    busy = value;
    createButton.disabled = value;
    joinButton.disabled = value;
  };
  const readNickname = (): string | null => {
    const nickname = normalizeNickname(nicknameInput.value);
    if (nickname === null) {
      setError(`Введите ник — от 1 до ${NICKNAME_MAX} символов`);
      nicknameInput.focus();
      return null;
    }
    session.setNickname(nickname);
    return nickname;
  };

  // Ник вводится один раз: оба сценария (создать комнату / войти) используют одно и то же поле.
  const nicknameBlock = el('div', { class: 'field' }, el('label', { for: 'nickname' }, 'Ваш ник'), nicknameInput);

  const createForm = el(
    'form',
    { class: 'card', id: 'create-form', novalidate: true },
    el('h2', {}, 'Создать комнату'),
    el('p', { class: 'muted' }, 'Вы станете ведущим: выбираете видео и управляете просмотром. Приглашение — ссылка с ID комнаты.'),
    createButton,
  );
  createForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    const nickname = readNickname();
    if (!nickname) return;
    setBusy(true);
    setError('');
    handlers.onCreate(nickname).catch((err: unknown) => {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Не удалось создать комнату');
    });
  });

  const joinForm = el(
    'form',
    { class: 'card', id: 'join-form', novalidate: true },
    el('h2', {}, 'Войти по приглашению'),
    el('p', { class: 'muted' }, 'Откройте ссылку-приглашение или вставьте ID комнаты. Ник увидит только тот, кто в комнате.'),
    el('label', { for: 'room-id' }, 'Комната'),
    roomInput,
    joinButton,
  );
  joinForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    const nickname = readNickname();
    if (!nickname) return;
    const roomId = extractRoomId(roomInput.value);
    if (!roomId) {
      setError('Вставьте ссылку-приглашение или 12-символьный ID комнаты');
      roomInput.focus();
      return;
    }
    setBusy(true);
    setError('');
    handlers.onJoin(roomId, nickname).catch((err: unknown) => {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Не удалось войти в комнату');
    });
  });

  const page = el(
    'main',
    { class: 'home' },
    el(
      'header',
      { class: 'home-header' },
      el('p', { class: 'brand' }, 'CoViewing'),
      el('h1', {}, 'Смотреть вместе — на одной секунде'),
      el('p', { class: 'lead' }, 'Создайте комнату, отправьте ссылку друзьям и включите видео с Rutube. Play, пауза и перемотка ведущего повторяются у всех участников.'),
    ),
    error,
    nicknameBlock,
    el('section', { class: 'home-grid' }, createForm, joinForm),
    el(
      'section',
      { class: 'card how' },
      el('h2', {}, 'Как это работает'),
      el(
        'ol',
        {},
        el('li', {}, 'Создатель получает ссылку-приглашение вида /room/<ID>.'),
        el('li', {}, 'Участники открывают её, вводят ник и попадают в комнату без регистрации.'),
        el('li', {}, 'Ведущий вставляет ссылку на видео Rutube — плеер появляется у всех.'),
        el('li', {}, 'Play, пауза и перемотка ведущего синхронизируются; гость может нажать «Синхронизировать», чтобы догнать комнату.'),
      ),
      el('p', { class: 'muted' }, 'Поддерживается только Rutube: произвольные сайты и чужой HTML-код не встраиваются.'),
    ),
  );
  root.replaceChildren(page);
}
/** Принимает 12-символьный ID или ссылку вида http(s)://host/[<base>/]room/<ID>. */
export function extractRoomId(raw: string): string | null {
  const value = raw.trim();
  if (/^[A-Za-z0-9_-]{12}$/.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value, 'http://localhost');
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  // Ссылка с GitHub Pages может содержать префикс репозитория: /coviewing/room/<ID>.
  const match = /^\/(?:[^/]+\/)*room\/([A-Za-z0-9_-]{12})\/?$/.exec(url.pathname);
  return match ? (match[1] as string) : null;
}
