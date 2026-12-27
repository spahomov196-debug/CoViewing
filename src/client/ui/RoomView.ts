import type { RoomViewState } from '../room/RoomController';
import { el } from './dom';
import { createSearchPanel } from './SearchPanel';

export type RoomViewHandlers = {
  onInviteLink(): string;
  onSetSource(url: string): void;
  /** Ведущий выбрал видео из поиска Rutube: включаем его всей комнате. */
  onPickSearchResult(videoId: string): void;
  onSync(): void;
  /** Локальная настройка устройства: пропускать рекламу Rutube (в комнату не уходит). */
  onAdSkipChange(enabled: boolean): void;
};

export type RoomView = {
  readonly playerContainer: HTMLElement;
  render(state: RoomViewState, diagnosticsText: string): void;
};

/**
 * Отрисовка комнаты. Создаёт DOM один раз и дальше только обновляет текст/атрибуты,
 * чтобы не пересоздавать iframe плеера при каждом изменении состояния.
 */
export function createRoomView(root: HTMLElement, handlers: RoomViewHandlers): RoomView {
  const roleBadge = el('span', { class: 'badge', id: 'role-badge' }, '…');
  const statusText = el('span', { class: 'status', id: 'conn-status', role: 'status' }, 'Подключение…');
  const roomTitle = el('code', { class: 'room-id', id: 'room-id-label' }, '');
  const copyButton = el('button', { type: 'button', class: 'secondary small', id: 'copy-invite' }, 'Скопировать ссылку') as HTMLButtonElement;
  const inviteInput = el('input', { type: 'text', id: 'invite-link', readonly: true, class: 'invite-link', 'aria-label': 'Ссылка-приглашение' }) as HTMLInputElement;
  const copyNote = el('span', { class: 'muted', id: 'copy-note', role: 'status' });

  const participantsList = el('ul', { class: 'participants', id: 'participants' });

  // Источник: форма видна только хосту.
  const sourceForm = el('form', { class: 'source-form', id: 'source-form', hidden: true, novalidate: true });
  const sourceInput = el('input', {
    type: 'text',
    id: 'source-url',
    name: 'sourceUrl',
    autocomplete: 'off',
    placeholder: 'https://rutube.ru/video/<id>/',
    'aria-label': 'Ссылка на видео Rutube',
  }) as HTMLInputElement;
  const sourceButton = el('button', { type: 'submit', class: 'primary', id: 'source-apply' }, 'Включить видео') as HTMLButtonElement;
  sourceForm.append(el('label', { for: 'source-url' }, 'Ссылка на видео Rutube'), el('div', { class: 'row' }, sourceInput, sourceButton));
  sourceForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (sourceInput.value.trim().length === 0) return;
    handlers.onSetSource(sourceInput.value);
  });

  // Поиск видео на Rutube (только у ведущего): обложка, полное название, канал под ним.
  const searchPanel = createSearchPanel({ onPick: (videoId) => handlers.onPickSearchResult(videoId) });


  const guestHint = el('p', { class: 'muted', id: 'guest-hint', hidden: true }, 'Видео и воспроизведением управляет создатель комнаты. Если картинка отстала или звук не запустился — нажмите «Синхронизировать».');

  // Плеер.
  const playerContainer = el('div', { class: 'player-container', id: 'player-container' });
  const playerPlaceholder = el('p', { class: 'player-placeholder', id: 'player-placeholder' }, 'Ведущий ещё не выбрал видео');
  const playerMessage = el('p', { class: 'player-message', id: 'player-message', role: 'alert', hidden: true });
  /** Оверлей поверх iframe, пока у этого устройства идёт реклама: подсказка + настройка (если выкл.). */
  const adOverlay = el('div', { class: 'ad-overlay', id: 'ad-overlay', hidden: true, role: 'status' });
  const adOverlayText = el('p', { class: 'ad-overlay-text', id: 'ad-overlay-text' }, 'Реклама идёт только у вас — остальные продолжают смотреть. Плеер сам пропустит ролик, когда появится кнопка «Пропустить».');
  const enableSkipButton = el('button', { type: 'button', class: 'primary small', id: 'ad-enable-skip' }, 'Пропускать рекламу на этом устройстве') as HTMLButtonElement;
  enableSkipButton.addEventListener('click', () => handlers.onAdSkipChange(true));
  adOverlay.append(adOverlayText, el('div', { class: 'row ad-overlay-actions' }, enableSkipButton));

  // Управление синхронизацией.
  const syncButton = el('button', { type: 'button', class: 'primary', id: 'sync-button' }, 'Синхронизировать') as HTMLButtonElement;
  syncButton.addEventListener('click', () => handlers.onSync());
  const syncHint = el('span', { class: 'muted', id: 'sync-hint' }, '');
  const diagnostics = el('code', { class: 'diagnostics', id: 'sync-diagnostics' }, '');

  // Локальный пропуск рекламы: настройка только этого браузера/устройства.
  const adSkipToggle = el('input', { type: 'checkbox', id: 'ad-skip-toggle' }) as HTMLInputElement;
  adSkipToggle.addEventListener('change', () => handlers.onAdSkipChange(adSkipToggle.checked));
  const adSkipRow = el(
    'label',
    { class: 'toggle', for: 'ad-skip-toggle' },
    adSkipToggle,
    el('span', {}, 'Локальный пропуск рекламы'),
  );
  const adSkipHint = el('span', { class: 'muted ad-skip-hint', id: 'ad-skip-hint' }, 'только на этом устройстве; когда Rutube покажет «Пропустить»');

  const errorBanner = el('p', { class: 'banner error', id: 'room-error', role: 'alert', hidden: true });

  const closedBanner = el('div', { class: 'banner closed', id: 'room-closed', hidden: true });
  const closedText = el('p', { id: 'room-closed-text' });
  const leaveButton = el('a', { href: '/', class: 'secondary button-link', id: 'leave-room' }, 'На главную');
  closedBanner.append(closedText, leaveButton);

  const page = el(
    'main',
    { class: 'room' },
    el(
      'header',
      { class: 'room-header' },
      el('div', { class: 'room-title' }, el('h1', {}, 'Комната '), roomTitle, roleBadge),
      el('div', { class: 'room-status' }, statusText),
    ),
    closedBanner,
    errorBanner,
    el(
      'section',
      { class: 'share card' },
      el('label', { for: 'invite-link' }, 'Ссылка-приглашение'),
      el('div', { class: 'row' }, inviteInput, copyButton, copyNote),
    ),
    el(
      'section',
      { class: 'watch card' },
      sourceForm,
      searchPanel.element,
      guestHint,
      el('div', { class: 'player-frame' }, playerContainer, playerPlaceholder, adOverlay, playerMessage),
      el(
        'div',
        { class: 'sync-bar' },
        syncButton,
        syncHint,
        diagnostics,
      ),
      el('div', { class: 'ad-skip-row' }, adSkipRow, adSkipHint),
    ),
    el(
      'section',
      { class: 'people card' },
      el('h2', {}, 'Участники'),
      participantsList,
    ),
  );
  root.replaceChildren(page);

  copyButton.addEventListener('click', () => {
    if (inviteInput.value) {
      // navigator.clipboard доступен только в secure context (localhost — да).
      navigator.clipboard?.writeText(inviteInput.value).then(
        () => (copyNote.textContent = 'Скопировано'),
        () => {
          inviteInput.select();
          copyNote.textContent = 'Скопируйте выделенную ссылку';
        },
      );
    }
  });

  const inviteUrl = handlers.onInviteLink();
  inviteInput.value = inviteUrl;

  let lastParticipantsKey = '';

  const renderParticipants = (state: RoomViewState) => {
    const key = JSON.stringify(state.participants.map((p) => [p.id, p.nickname, p.role, p.online, p.id === state.hostId])) + String(state.hostId);
    if (key === lastParticipantsKey) return;
    lastParticipantsKey = key;
    participantsList.replaceChildren(
      ...state.participants.map((p) => {
        const tags: string[] = [];
        if (p.id === state.hostId) tags.push('ведущий');
        if (!p.online) tags.push('офлайн');
        return el(
          'li',
          { class: p.online ? 'online' : 'offline', 'data-participant': p.id, 'data-role': p.id === state.hostId ? 'host' : 'guest' },
          el('span', { class: 'dot', 'aria-hidden': 'true' }),
          el('span', { class: 'nick' }, p.nickname),
          tags.length > 0 ? el('span', { class: 'tag' }, tags.join(', ')) : null,
        );
      }),
    );
  };

  const render = (state: RoomViewState, diagnosticsText: string): void => {
    const isHost = state.role === 'host';
    const closed = state.status === 'closed';

    roomTitle.textContent = state.roomId;
    roleBadge.textContent = state.role === 'host' ? 'вы ведущий' : state.role === 'guest' ? 'вы гость' : '…';
    roleBadge.dataset.role = state.role ?? 'none';
    document.title = `${state.nickname} · комната ${state.roomId} · CoViewing`;

    const statusLabels: Record<string, string> = {
      idle: 'Ожидание',
      connecting: 'Подключение…',
      open: 'Подключено',
      joined: 'В комнате',
      reconnecting: 'Переподключение…',
      closed: 'Закрыта',
      error: 'Ошибка',
    };
    statusText.textContent = statusLabels[state.status] ?? state.status;
    statusText.dataset.status = state.status;

    closedBanner.hidden = !closed;
    if (closed) closedText.textContent = state.closeReason ?? 'Комната закрыта';
    errorBanner.hidden = closed || !state.error;
    errorBanner.textContent = state.error ?? '';

    sourceForm.hidden = !(isHost && (state.status === 'joined' || state.status === 'reconnecting' || state.status === 'open'));
    // Поиск доступен только ведущему: выбор карточки меняет источник для всей комнаты.
    const searchVisible = isHost && !closed;
    searchPanel.setVisible(searchVisible);
    searchPanel.setDisabled(!(searchVisible && (state.status === 'joined' || state.status === 'reconnecting' || state.status === 'open')));
    sourceButton.disabled = state.playerStatus === 'loading' && sourceInput.value.trim().length === 0;
    const sourceReady = state.status === 'joined';
    syncButton.disabled = !sourceReady || !state.source;
    syncButton.title = isHost ? 'Разослать всем текущее время и статус вашего плеера' : 'Подтянуть ваш плеер к текущему времени комнаты';
    syncHint.textContent = !state.source
      ? isHost
        ? 'Вставьте ссылку на видео Rutube, чтобы начать.'
        : 'Ждём, пока ведущий выберет видео.'
      : isHost
        ? 'Управляйте плеером — play, пауза и перемотка синхронизируются. Кнопка разошлёт ваше фактическое время.'
        : state.playback?.playing
          ? 'Плеер должен повторять действия ведущего. Если нет — нажмите кнопку.'
          : 'Комната на паузе.';
    diagnostics.textContent = diagnosticsText;

    guestHint.hidden = !(state.role === 'guest');

    const placeholderText = closed
      ? 'Комната закрыта'
      : !state.source
        ? isHost
          ? 'Вставьте ссылку на видео Rutube — плеер появится здесь и у всех участников.'
          : 'Ведущий ещё не выбрал видео.'
        : state.playerStatus === 'loading'
          ? 'Загружаем плеер Rutube…'
          : '';
    playerPlaceholder.textContent = placeholderText;
    playerPlaceholder.hidden = placeholderText.length === 0;

    const message = closed ? null : state.playerMessage ?? (state.playerStatus === 'error' ? 'Плеер не загрузился' : null);
    playerMessage.hidden = message === null;
    playerMessage.textContent = message ?? '';

    // Реклама идёт только у этого устройства; остальных она не касается (их время и статус — в комнате).
    adOverlay.hidden = closed || !state.adPlaying;
    enableSkipButton.hidden = state.adSkipEnabled;
    adOverlayText.textContent = state.adSkipEnabled
      ? 'Реклама идёт только у вас — остальные продолжают смотреть. Ждём кнопку «Пропустить» — пропустим автоматически.'
      : 'Реклама идёт только у вас — остальные продолжают смотреть.';

    // Настройка локальная: не зависит от роли, комнаты и сервера.
    adSkipToggle.checked = state.adSkipEnabled;
    adSkipToggle.disabled = closed;
    adSkipHint.textContent = state.adSkipEnabled
      ? 'включено: ролики пропускаются на этом устройстве, как только Rutube покажет «Пропустить»'
      : 'только на этом устройстве; когда Rutube покажет «Пропустить»';

    renderParticipants(state);

    // После закрытия комнаты плеер убираем: смотреть в одиночку в «закрытой» комнате нелогично.
    if (closed && playerContainer.childElementCount > 0) playerContainer.replaceChildren();
  };

  return { playerContainer, render };
}
