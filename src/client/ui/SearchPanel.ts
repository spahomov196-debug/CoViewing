import { formatDuration, SEARCH_MIN_QUERY_LENGTH, type SearchResponse, type SearchVideo } from '../../shared/search';
import { apiUrl } from '../config';
import { el } from './dom';

export type SearchPanelHandlers = {
  /** Пользователь выбрал видео из списка — включаем его всей комнате. */
  onPick(videoId: string): void;
};

export type SearchPanel = {
  readonly element: HTMLElement;
  /** Показывает/скрывает блок целиком (в комнате он виден только ведущему). */
  setVisible(visible: boolean): void;
  /** Отключает поле ввода, когда комната закрыта или ещё не подключена. */
  setDisabled(disabled: boolean): void;
};

/** Задержка перед запросом после последнего ввода символа. */
const DEBOUNCE_MS = 300;
/** Догрузка следующей страницы — только когда до низа списка осталось меньше этого (px). */
const LOAD_MORE_THRESHOLD_PX = 80;

type State =
  | { kind: 'idle'; message: string | null }
  | { kind: 'loading' }
  | { kind: 'ready'; query: string; items: SearchVideo[]; hasNext: boolean; page: number }
  | { kind: 'error'; message: string };

const MIN_HINT = `Введите хотя бы ${SEARCH_MIN_QUERY_LENGTH} символа для поиска`;

/**
 * Поиск видео Rutube внутри комнаты (только у ведущего) в виде выпадающего списка под строкой поиска.
 *
 * Поведение:
 *  - запрос уходит по вводу, когда в строке не меньше SEARCH_MIN_QUERY_LENGTH символов (с дебаунсом);
 *    каждый новый символ отменяет предыдущий запрос и обновляет список;
 *  - список — оверлей (position: absolute) внутри .search-box; он не меняет высоту страницы и не сдвигает
 *    элементы ниже, а ложится поверх них; прокручивается сам;
 *  - клик по свободной области вне строки и списка закрывает список; повторный клик по строке поиска
 *    открывает его снова (без нового запроса);
 *  - строка списка: обложка 16:9 слева, справа — полное название и под ним название канала;
 *  - прокрутка списка до низа догружает следующую страницу, если она есть.
 *
 * Браузер ходит не в rutube.ru (у него нет CORS), а в наш прокси /api/rutube/search.
 */
export function createSearchPanel(handlers: SearchPanelHandlers): SearchPanel {
  const input = el('input', {
    type: 'text',
    id: 'search-query',
    name: 'searchQuery',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'Поиск видео на Rutube — введите минимум 3 символа',
    'aria-label': 'Поиск видео на Rutube',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': 'false',
    'aria-controls': 'search-results',
  }) as HTMLInputElement;

  const form = el(
    'form',
    { class: 'search-form', id: 'search-form', role: 'search', novalidate: true },
    el('label', { for: 'search-query' }, 'Поиск на Rutube'),
    el('div', { class: 'search-input-row' }, input),
  );

  const status = el('p', { class: 'search-status', id: 'search-status', role: 'status', hidden: true });
  const list = el('ul', { class: 'search-results', id: 'search-results', role: 'listbox', 'aria-label': 'Найденные видео', hidden: true });
  const listFooter = el('p', { class: 'search-footer', id: 'search-more', hidden: true }, '');
  const dropdown = el('div', { class: 'search-dropdown', id: 'search-dropdown', hidden: true }, list, listFooter);

  const element = el('section', { class: 'search-box', id: 'search-box', hidden: true, 'aria-label': 'Поиск видео на Rutube' }, form, dropdown, status);

  let state: State = { kind: 'idle', message: null };
  let requestSeq = 0;
  let disabled = false;
  /**
   * Открыт ли список. false — пользователь свернул его кликом по свободной области;
   * true — список показан (если есть что показать). Ввод нового символа снова открывает список.
   */
  let open = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let loadingMore = false;

  const setStatus = (text: string | null, kind: 'info' | 'error' = 'info') => {
    status.hidden = text === null;
    status.textContent = text ?? '';
    status.dataset.kind = kind;
  };

  const hasListContent = (): boolean => {
    if (state.kind === 'ready') return state.items.length > 0;
    if (state.kind === 'loading') return list.childElementCount > 0;
    return false;
  };

  /** Приводит видимость выпадающего списка к состоянию: open && есть что показать. */
  const syncDropdownVisibility = (): void => {
    const show = !disabled && open && hasListContent();
    dropdown.hidden = !show;
    input.setAttribute('aria-expanded', show ? 'true' : 'false');
    if (show) {
      list.hidden = false;
      listFooter.hidden = !(state.kind === 'ready' && state.hasNext);
      listFooter.textContent = loadingMore ? 'Загружаем ещё…' : state.kind === 'ready' && state.hasNext ? 'Прокрутите список, чтобы загрузить ещё' : '';
    } else {
      list.hidden = true;
      listFooter.hidden = true;
    }
  };

  const renderRow = (video: SearchVideo): HTMLLIElement => {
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
        width: 240,
        height: 135,
      });
      // Битая/недоступная обложка — показываем заглушку вместо иконки сломанного изображения.
      img.addEventListener('error', () => {
        img.replaceWith(el('span', { class: 'search-thumb search-thumb-empty', 'aria-hidden': 'true' }, 'Rutube'));
      });
      thumbWrap.prepend(img);
    } else {
      thumbWrap.prepend(el('span', { class: 'search-thumb search-thumb-empty', 'aria-hidden': 'true' }, 'Rutube'));
    }
    // Название и канал попадают в DOM только как textContent (el() не парсит HTML).
    const title = el('span', { class: 'search-title', title: video.title }, video.title);
    const author = el('span', { class: 'search-author' }, video.author);
    const button = el(
      'button',
      { type: 'button', class: 'search-card', 'data-video-id': video.videoId, role: 'option', title: `Включить: ${video.title}` },
      thumbWrap,
      el('span', { class: 'search-meta' }, title, author),
    ) as HTMLButtonElement;
    button.addEventListener('click', () => {
      if (disabled) return;
      handlers.onPick(video.videoId);
    });
    return el('li', { class: 'search-item', role: 'presentation' }, button);
  };

  const renderList = (): void => {
    if (state.kind === 'ready') {
      // Полный ререндер только при смене запроса/набора; догрузка добавляет строки в конец (см. load).
      list.replaceChildren(...state.items.map(renderRow));
    } else if (state.kind === 'idle' || state.kind === 'error') {
      list.replaceChildren();
    }
    syncDropdownVisibility();
  };

  const cancelPending = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  /** Загружает страницу результатов. append=true доступен только для того же запроса. */
  const load = async (query: string, page: number, append: boolean): Promise<void> => {
    const trimmed = query.trim();
    if (trimmed.length < SEARCH_MIN_QUERY_LENGTH) return;
    const seq = ++requestSeq;
    const prev = append && state.kind === 'ready' && state.query === trimmed ? state : null;
    const prevItems = prev ? prev.items : [];
    const prevPage = prev ? prev.page : 0;
    loadingMore = append && prev !== null;
    if (!append) {
      state = { kind: 'loading' };
      open = true;
      list.replaceChildren();
      setStatus(null);
      renderList();
    } else {
      syncDropdownVisibility();
    }
    input.dataset.busy = '1';
    list.setAttribute('aria-busy', 'true');
    try {
      const params = new URLSearchParams({ query: trimmed, page: String(page), pageSize: '12' });
      const response = await fetch(apiUrl(`/api/rutube/search?${params.toString()}`), { headers: { Accept: 'application/json' } });
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (seq !== requestSeq) return;
      if (!response.ok) {
        const message = payload && typeof payload === 'object' && typeof (payload as { error?: unknown }).error === 'string' ? (payload as { error: string }).error : `Поиск не удался (HTTP ${response.status})`;
        if (append && prev) {
          state = { ...prev };
          loadingMore = false;
          setStatus(`Не удалось догрузить: ${message}`, 'error');
          syncDropdownVisibility();
        } else {
          state = { kind: 'error', message };
          open = false;
          setStatus(message, 'error');
          renderList();
        }
        return;
      }
      const data = payload && typeof payload === 'object' ? (payload as Partial<SearchResponse>) : {};
      const items = Array.isArray(data.items) ? data.items : [];
      const base = prev ? prevItems : [];
      const merged = [...base, ...items].filter((item, index, all) => all.findIndex((x) => x.videoId === item.videoId) === index);
      const responsePage = typeof data.page === 'number' ? data.page : page;
      const newState: State = {
        kind: 'ready',
        query: trimmed,
        items: merged,
        hasNext: data.hasNext === true,
        // Если сервер вернул пустую/повторную страницу при догрузке, не зацикливаемся на той же странице.
        page: append && items.length === 0 ? prevPage : Math.max(responsePage, prevPage),
      };
      loadingMore = false;
      const sameRequest = prev !== null && merged === base;
      state = newState;
      if (merged.length === 0) {
        open = false;
        syncDropdownVisibility();
        setStatus('Ничего не нашлось. Попробуйте другую фразу.', 'info');
        return;
      }
      setStatus(null);
      if (sameRequest) {
        // Догрузка: добавляем только новые строки, сохраняя позицию прокрутки.
        const existing = list.childElementCount;
        list.append(...merged.slice(existing).map(renderRow));
        syncDropdownVisibility();
      } else {
        open = true;
        renderList();
      }
    } catch {
      if (seq !== requestSeq) return;
      loadingMore = false;
      if (append && prev) {
        state = { ...prev };
        setStatus('Не удалось догрузить результаты: сеть недоступна', 'error');
        syncDropdownVisibility();
      } else {
        state = { kind: 'error', message: 'Не удалось выполнить поиск: сеть недоступна' };
        open = false;
        setStatus('Не удалось выполнить поиск: сеть недоступна', 'error');
        renderList();
      }
    } finally {
      if (seq === requestSeq) {
        delete input.dataset.busy;
        list.removeAttribute('aria-busy');
      }
    }
  };

  /** Планирует поиск по вводу: сбрасывает прошлый таймер и отменяет устаревающие запросы. */
  const scheduleSearch = (): void => {
    cancelPending();
    const raw = input.value;
    const trimmed = raw.trim();
    // Ввод нового символа снова раскрывает список (если есть что показать).
    open = true;
    if (trimmed.length === 0) {
      requestSeq += 1; // отменяем ответы в пути: пустая строка — список закрыт
      loadingMore = false;
      state = { kind: 'idle', message: null };
      setStatus(null);
      list.replaceChildren();
      syncDropdownVisibility();
      return;
    }
    if (trimmed.length < SEARCH_MIN_QUERY_LENGTH) {
      requestSeq += 1;
      loadingMore = false;
      state = { kind: 'idle', message: MIN_HINT };
      setStatus(MIN_HINT, 'info');
      syncDropdownVisibility();
      return;
    }
    // Если этот запрос уже загружен/загружается — просто раскрываем список, без лишнего запроса.
    if (state.kind === 'ready' && state.query === trimmed) {
      setStatus(null);
      syncDropdownVisibility();
      return;
    }
    state = { kind: 'loading' };
    setStatus(null);
    syncDropdownVisibility();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void load(trimmed, 1, false);
    }, DEBOUNCE_MS);
  };

  input.addEventListener('input', scheduleSearch);

  // Повторный клик по строке поиска: свернуть/раскрыть уже найденный список без нового запроса.
  input.addEventListener('click', () => {
    if (disabled) return;
    if (dropdown.hidden) {
      if (hasListContent()) {
        open = true;
        syncDropdownVisibility();
      }
    }
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !dropdown.hidden) {
      event.preventDefault();
      open = false;
      syncDropdownVisibility();
    }
  });

  // Enter в форме не должен перезагружать страницу; поиск уже идёт по вводу.
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const trimmed = input.value.trim();
    if (dropdown.hidden && hasListContent() && state.kind === 'ready' && state.query === trimmed) {
      open = true;
      syncDropdownVisibility();
      return;
    }
    scheduleSearch();
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      if (trimmed.length >= SEARCH_MIN_QUERY_LENGTH) void load(trimmed, 1, false);
    }
  });

  // Клик по свободной области сайта закрывает список; клики внутри блока поиска — нет.
  document.addEventListener('click', (event) => {
    if (dropdown.hidden) return;
    const target = event.target;
    if (target instanceof Node && element.contains(target)) return;
    open = false;
    syncDropdownVisibility();
  });

  // Прокрутка списка до низа догружает следующую страницу. Скроллится контейнер .search-dropdown
  // (у него overflow-y: auto и ограниченная высота), а не вложенный ul.
  dropdown.addEventListener(
    'scroll',
    () => {
      if (disabled || loadingMore || state.kind !== 'ready' || !state.hasNext) return;
      if (dropdown.scrollTop + dropdown.clientHeight >= dropdown.scrollHeight - LOAD_MORE_THRESHOLD_PX) {
        const query = state.query;
        const page = state.page + 1;
        cancelPending();
        void load(query, page, true);
      }
    },
    { passive: true },
  );

  syncDropdownVisibility();

  return {
    element,
    setVisible(visible: boolean) {
      element.hidden = !visible;
      if (!visible) {
        open = false;
        syncDropdownVisibility();
      }
    },
    setDisabled(value: boolean) {
      disabled = value;
      input.disabled = value;
      if (value) {
        cancelPending();
        open = false;
      }
      syncDropdownVisibility();
    },
  };
}
