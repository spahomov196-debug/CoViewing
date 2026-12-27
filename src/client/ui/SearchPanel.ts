import { formatDuration, type SearchResponse, type SearchVideo } from '../../shared/search';
import { apiUrl } from '../config';
import { el } from './dom';

export type SearchPanelHandlers = {
  /** Пользователь выбрал карточку — включаем это видео всей комнате. */
  onPick(videoId: string): void;
};

export type SearchPanel = {
  readonly element: HTMLElement;
  /** Показывает/скрывает блок (в комнате он виден только ведущему). */
  setVisible(visible: boolean): void;
  /** Отключает элементы, когда комната закрыта или ещё не подключена. */
  setDisabled(disabled: boolean): void;
};

type State =
  | { kind: 'idle' }
  | { kind: 'loading'; append: boolean }
  | { kind: 'ready'; query: string; items: SearchVideo[]; hasNext: boolean; page: number }
  | { kind: 'error'; message: string };

/**
 * Поиск видео Rutube внутри комнаты (только у ведущего).
 * Браузер ходит не в rutube.ru (у него нет CORS), а в наш прокси /api/rutube/search.
 * Карточка: обложка 16:9, полное название (без обрезки в одну строку), под ним — название канала.
 */
export function createSearchPanel(handlers: SearchPanelHandlers): SearchPanel {
  const input = el('input', {
    type: 'text',
    id: 'search-query',
    name: 'searchQuery',
    autocomplete: 'off',
    placeholder: 'Например: матрица, документальный фильм, кот',
    'aria-label': 'Поиск видео на Rutube',
  }) as HTMLInputElement;
  const submitButton = el('button', { type: 'submit', class: 'primary', id: 'search-submit' }, 'Найти') as HTMLButtonElement;
  const form = el(
    'form',
    { class: 'search-form', id: 'search-form', role: 'search', novalidate: true },
    el('label', { for: 'search-query' }, 'Поиск на Rutube'),
    el('div', { class: 'row' }, input, submitButton),
  );

  const status = el('p', { class: 'muted search-status', id: 'search-status', role: 'status', hidden: true });
  const grid = el('ul', { class: 'search-results', id: 'search-results', 'aria-live': 'polite' });
  const moreButton = el('button', { type: 'button', class: 'secondary', id: 'search-more', hidden: true }, 'Показать ещё') as HTMLButtonElement;
  const resultsWrap = el('div', { class: 'search-results-wrap', id: 'search-results-wrap', hidden: true }, grid, moreButton);

  const element = el('section', { class: 'search-box', id: 'search-box', hidden: true, 'aria-label': 'Поиск видео на Rutube' }, form, status, resultsWrap);

  let state: State = { kind: 'idle' };
  let requestSeq = 0;
  let disabled = false;
  let lastResponse: SearchResponse | null = null;

  const setStatus = (text: string | null, kind: 'info' | 'error' = 'info') => {
    status.hidden = text === null;
    status.textContent = text ?? '';
    status.dataset.kind = kind;
  };

  const renderCard = (video: SearchVideo): HTMLElement => {
    const duration = formatDuration(video.durationSec);
    const thumbWrap = el('span', { class: 'search-thumb-wrap' }, duration ? el('span', { class: 'search-duration' }, duration) : null);
    if (video.thumbnailUrl) {
      const img = el('img', {
        class: 'search-thumb',
        src: video.thumbnailUrl,
        alt: '',
        loading: 'lazy',
        decoding: 'async',
        referrerpolicy: 'no-referrer',
        width: 320,
        height: 180,
      });
      // Битая/недоступная обложка — показываем заглушку вместо иконки сломанного изображения.
      img.addEventListener('error', () => {
        img.replaceWith(el('span', { class: 'search-thumb search-thumb-empty', 'aria-hidden': 'true' }, 'Rutube'));
      });
      thumbWrap.prepend(img);
    } else {
      thumbWrap.prepend(el('span', { class: 'search-thumb search-thumb-empty', 'aria-hidden': 'true' }, 'Rutube'));
    }
    // Текст названия и канала попадает в DOM только как textContent (el() не парсит HTML).
    const title = el('span', { class: 'search-title', title: video.title }, video.title);
    const author = el('span', { class: 'search-author' }, video.author);
    const button = el(
      'button',
      { type: 'button', class: 'search-card', 'data-video-id': video.videoId, title: `Включить: ${video.title}` },
      thumbWrap,
      title,
      author,
    ) as HTMLButtonElement;
    button.addEventListener('click', () => {
      if (disabled) return;
      handlers.onPick(video.videoId);
    });
    return el('li', { class: 'search-item' }, button);
  };

  const renderResults = () => {
    if (state.kind === 'ready') {
      grid.replaceChildren(...state.items.map(renderCard));
      resultsWrap.hidden = state.items.length === 0;
      moreButton.hidden = !state.hasNext;
      submitButton.disabled = disabled;
      input.disabled = disabled;
      return;
    }
    if (state.kind === 'loading') {
      submitButton.disabled = true;
      input.disabled = true;
      if (!state.append) {
        grid.replaceChildren();
        resultsWrap.hidden = true;
      }
      return;
    }
    submitButton.disabled = disabled;
    input.disabled = disabled;
    if (state.kind === 'idle') resultsWrap.hidden = true;
  };

  /** Загружает страницу результатов; append=true — догрузка «Показать ещё». */
  const load = async (query: string, page: number, append: boolean): Promise<void> => {
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      state = { kind: 'idle' };
      setStatus('Введите хотя бы 2 символа для поиска', 'error');
      renderResults();
      return;
    }
    const seq = ++requestSeq;
    const prev = append && state.kind === 'ready' ? state : null;
    const prevItems = prev ? prev.items : [];
    state = { kind: 'loading', append };
    moreButton.hidden = true;
    setStatus(append ? 'Догружаем результаты…' : 'Ищем на Rutube…');
    submitButton.dataset.busy = '1';
    grid.setAttribute('aria-busy', 'true');
    renderResults();
    try {
      const params = new URLSearchParams({ query: trimmed, page: String(page) });
      const response = await fetch(apiUrl(`/api/rutube/search?${params.toString()}`), { headers: { Accept: 'application/json' } });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (seq !== requestSeq) return; // устаревший ответ — пользователь уже ищет другое
      if (!response.ok) {
        const message = payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string' ? (payload as { error: string }).error : `Поиск не удался (HTTP ${response.status})`;
        if (append && prev) {
          state = { ...prev };
          setStatus(`Не удалось догрузить: ${message}`, 'error');
        } else {
          state = { kind: 'error', message };
          setStatus(message, 'error');
        }
        renderResults();
        return;
      }
      const data = payload && typeof payload === 'object' ? (payload as Partial<SearchResponse>) : {};
      const items = Array.isArray(data.items) ? data.items : [];
      const merged = [...prevItems, ...items].filter((item, index, all) => all.findIndex((x) => x.videoId === item.videoId) === index);
      lastResponse = { items, page: typeof data.page === 'number' ? data.page : page, pageSize: typeof data.pageSize === 'number' ? data.pageSize : items.length, hasNext: data.hasNext === true };
      state = { kind: 'ready', query: trimmed, items: merged, hasNext: lastResponse.hasNext, page: lastResponse.page };
      setStatus(merged.length === 0 ? 'Ничего не нашлось. Попробуйте другую фразу.' : null);
      renderResults();
    } catch {
      if (seq !== requestSeq) return;
      if (append && prev) {
        state = { ...prev };
        setStatus('Не удалось догрузить результаты: сеть недоступна', 'error');
      } else {
        state = { kind: 'error', message: 'Не удалось выполнить поиск: сеть недоступна' };
        setStatus('Не удалось выполнить поиск: сеть недоступна', 'error');
      }
      renderResults();
    } finally {
      if (seq === requestSeq) {
        delete submitButton.dataset.busy;
        grid.removeAttribute('aria-busy');
      }
    }
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (disabled) return;
    setStatus(null);
    void load(input.value, 1, false);
  });

  moreButton.addEventListener('click', () => {
    if (disabled || state.kind !== 'ready') return;
    void load(state.query, state.page + 1, true);
  });

  // Enter в поле — обычная отправка формы; очистка поля возвращает подсказку, но результаты оставляет,
  // пока не начат новый поиск (чтобы случайно не потерять список).
  input.addEventListener('input', () => {
    if (input.value.trim().length === 0 && state.kind === 'error') {
      state = { kind: 'idle' };
      setStatus(null);
      renderResults();
    }
  });

  renderResults();

  return {
    element,
    setVisible(visible: boolean) {
      element.hidden = !visible;
    },
    setDisabled(value: boolean) {
      disabled = value;
      moreButton.disabled = value;
      renderResults();
    },
  };
}
