# CoViewing

Совместный просмотр видео **Rutube** в реальном времени: один участник создаёт комнату и отправляет ссылку-приглашение, остальные входят по нику без регистрации. Play, пауза и перемотка ведущего синхронизируются у всех через WebSocket.

## Что умеет (MVP)

- Комната создаётся на главной странице; ссылка-приглашение — `/room/<12-символьный ID>`.
- Вход по ссылке: только ник. Две вкладки одного браузера — два разных участника.
- Источник — только Rutube: `https://rutube.ru/video/<id>/` или `https://rutube.ru/play/embed/<id>`. Сервер сам извлекает ID и собирает embed-URL; произвольные сайты, HTML и JS-код не принимаются.
- Управляет только ведущий (создатель комнаты). Гости смотрят; их попытки play/pause/seek сервер отклоняет.
- Синхронизация: события плеера ведущего → состояние комнаты на сервере → команды плееру гостей (`player:play`, `player:pause`, `player:setCurrentTime` по официальному Embed API Rutube).
- Кнопка **«Синхронизировать»**: у гостя — запросить свежее состояние комнаты и подтянуться к нему (заодно это пользовательский жест для autoplay); у ведущего — разослать всем фактическое время и статус своего плеера.
- Дрейф: гость раз в секунду сверяет свою позицию с целью комнаты; при расхождении больше 0.75 с — перемотка (Rutube Embed API не умеет менять `playbackRate`).
- Реклама: пока у ведущего идёт рекламный ролик (включая midroll), комната ставится на паузу в фактической точке, а после ролика возобновляется с позиции ведущего. Собственный преролл гостя по окончании автоматически догоняет комнату.
- Если ведущий пропал, комната ждёт его `HOST_GRACE_MS` (по умолчанию 120 с), затем закрывается с уведомлением гостей. Пустая комната удаляется через `EMPTY_GRACE_MS` (60 с).
- Плеер переживает переподключение WebSocket и возвращение фокуса; перезагрузка вкладки ведущего сохраняет комнату и состояние.

Чего нет: чата, голоса, демонстрации экрана, аккаунтов, истории, других провайдеров, хранения комнат на диске.

## Запуск

Требования: Node.js ≥ 20.19 (проверено на 24.18), npm.

```powershell
npm install
npm run build      # собирает клиент в dist/
npm start          # http://localhost:8787
```

`npm start` поднимает один процесс: HTTP-сервер отдаёт `dist/`, `POST /api/rooms` создаёт комнату, WebSocket живёт на `/ws` того же порта.

Переменные окружения: `PORT` (8787), `HOST` (0.0.0.0), `HOST_GRACE_MS` (120000), `EMPTY_GRACE_MS` (60000), `ALLOWED_ORIGINS` (пусто; список origin'ов фронтенда через запятую — для CORS `/api` и фильтра Origin на WebSocket).

Проверка живости: `GET http://localhost:8787/api/health` → `{"ok":true,"rooms":0,"protocol":1}`.

Режим разработки: `npm run dev` (Vite на http://localhost:5173, проксирует `/api` и `/ws` на 8787; сам сервер — `npm run dev:server`). Для проверки синхронизации удобнее `npm run build && npm start` — один origin.

### HTTPS для интернета

Демо на `localhost` работает по `ws://`. Для публичного размещения: страница должна открываться по `https://`, тогда клиент автоматически использует `wss://<host>/ws` (см. `wsUrl()` в `src/client/config.ts`). Монолитный вариант (фронтенд + WebSocket на одном процессе) не требует CORS — достаточно HTTPS-прокси перед `npm start` или хостинга вроде Render по `render.yaml`.

## Деплой

**Живой фронтенд:** https://spahomov196-debug.github.io/CoViewing/ (GitHub Pages, workflow `Deploy frontend to GitHub Pages`, SHA `2427b2c`). Сейчас это только статика: кнопка «Создать комнату» вернёт `Сервер не создал комнату (HTTP 405)`, пока не заданы `VITE_API_BASE` и `VITE_WS_URL` и не поднят бэкенд.

### Вариант 1 — один Node-процесс (Render / Railway / VPS)

`render.yaml` описывает web-сервис `coviewing-server`: `npm ci --include=dev && npm run build`, старт `npm start`, health-check `/api/health`, бесплатный план. После деплоя сайт доступен по адресу вида `https://coviewing-server.onrender.com` — это и фронтенд, и WebSocket на одном origin, `ALLOWED_ORIGINS` не нужен. Ограничения бесплатного Render: сервис засыпает без трафика (первый заход 30–60 с), комнаты в памяти теряются при рестарте, WebSocket может обрываться при засыпании.

### Вариант 2 — фронтенд на GitHub Pages + бэкенд отдельно

`.github/workflows/deploy-pages.yml` на каждый push в `main` собирает клиент с `BASE_PATH=/<repo>/` и публикует `dist/` на GitHub Pages: `https://<user>.github.io/<repo>/`. Ссылка-приглашение получается вида `https://<user>.github.io/<repo>/room/<ID>`; прямой заход по ней на Pages обслуживается `404.html`, который сгенерирован под фактический base и переписывает адрес в `/?p=room/<ID>`.

На Pages работает только статика, поэтому бэкенд нужен отдельно (тот же `render.yaml` или свой VPS). Для сборки фронтенда под Pages задайте в GitHub: Settings → Secrets and variables → Actions → Variables:

- `VITE_API_BASE` = `https://<ваш-бэкенд>` (без завершающего слэша);
- `VITE_WS_URL` = `wss://<ваш-бэкенд>/ws`.

На бэкенде задайте `ALLOWED_ORIGINS=https://<user>.github.io` (origin без пути и слэша) — тогда `/api/rooms` отвечает CORS-заголовком только этому сайту, а WebSocket принимает same-origin, Pages-origin и не-браузерных клиентов без `Origin`; чужой сайт получает 403 до upgrade. Без `ALLOWED_ORIGINS` фильтр Origin выключен, а CORS-заголовки не выдаются — браузер с Pages не сможет создать комнату (`POST /api/rooms`), так что для раздельного хостинга переменная обязательна.

Проверка собранного под Pages фронтенда без деплоя:

```powershell
$env:BASE_PATH='/coviewing/'; $env:VITE_API_BASE='https://coviewing-server.onrender.com'; $env:VITE_WS_URL='wss://coviewing-server.onrender.com/ws'; npm run build
```

В `dist/index.html` пути ассетов станут `/coviewing/assets/...`, рядом появятся `404.html` и `.nojekyll`. Переменные сборки читаются из `import.meta.env` в `src/client/config.ts`; при обычном `npm run build` (без `BASE_PATH`) клиент ходит на тот же origin.

Production-режим GitHub Pages (`room/<ID>` отдаёт 404 и редиректит `404.html`) и раздельный хостинг проверены локально: `npm run build` с `BASE_PATH=/CoViewing/`, `VITE_API_BASE=http://127.0.0.1:8790`, `VITE_WS_URL=ws://127.0.0.1:8790/ws`, бэкенд с `ALLOWED_ORIGINS=https://spahomov196-debug.github.io,http://127.0.0.1:8791`, статика под префиксом `/CoViewing/`; `node scripts/e2e-browser.mjs 0c0c6fc1eee8c2c40019f94b492124ee http://127.0.0.1:8791/CoViewing/` → 34/34 (лог `artifacts/e2e-pages-build.log`).

## Проверка синхронизации в двух вкладках вручную

1. Вкладка A: открыть `http://localhost:8787`, ввести ник, нажать «Создать комнату». Появится `/room/<ID>` и ссылка-приглашение.
2. Вкладка B: открыть скопированную ссылку в **новой вкладке** (не «дублировать вкладку» — она копирует `sessionStorage` с токеном ведущего), ввести другой ник, войти. В обеих вкладках в списке двое; у A бейдж «вы ведущий», у B — «вы гость».
3. Вкладка A: вставить ссылку на видео Rutube и нажать «Включить видео». У обоих появляется одинаковый iframe `rutube.ru/play/embed/<id>`. У гостя формы выбора источника нет.
4. Play: нажать play в плеере Rutube у ведущего. У гостя воспроизведение запускается (после его собственной рекламы и с учётом autoplay-политики браузера — при необходимости нажать у гостя «Синхронизировать»).
5. Пауза/перемотка: поставить паузу или перемотать у ведущего — плеер гостя останавливается/перематывается в ту же точку. Строка под плеером у обоих показывает `цель · плеер · дрейф`; у гостя дрейф в пределах долей секунды.
6. Кнопка «Синхронизировать»: у гостя запрашивает свежий snapshot и подтягивает его плеер; у ведущего рассылает всем его фактическое время.
7. Закрыть вкладку A и подождать grace-период — у гостя появится сообщение о закрытии комнаты.

Автоматизированный вариант этого сценария — `node scripts/e2e-browser.mjs` (см. ниже).

## Тесты

```powershell
npm test           # 86 тестов: unit + WS-интеграция на реальном сервере, без браузера и сети
npm run typecheck  # tsc --noEmit
```

Что покрыто:

| Файл | Проверяет |
|---|---|
| `tests/playback.test.ts` | формула позиции, дрейф, порог/cooldown коррекции, редьюсер, оценка серверного времени по ping/pong |
| `tests/rutube.test.ts` | разбор Rutube URL (allowlist домена, только 32 hex-ID, отказ чужим сайтам/HTML/JS), нормализация postMessage-событий Embed API |
| `tests/rooms.test.ts` | комнаты, `hostToken` (только хеш в памяти, не попадает в snapshot), host-only управление, presence, grace-таймеры, смена вкладки ведущего, лимиты |
| `tests/syncEngine.test.ts` | применение play/pause/seek, коррекция дрейфа, cooldown, окно эха, реклама, ошибки плеера |
| `tests/rutubeAdapter.test.ts` | `RutubeAdapter` на фейковом iframe: embed URL, origin/source-фильтр postMessage, события, реклама и ложный `advert/adError`, destroy |
| `tests/hostAdapter.test.ts` | связка настоящих `RoomController` + `RutubeAdapter`: хост шлёт intent после рекламы, midroll ставит паузу и возобновляет с позиции хоста, гость управляет своим iframe |
| `tests/roomController.test.ts` | `RoomController` на фейковом плеере и транспорте: эхо, host/guest поведение, смена источника, переподключение, закрытие |
| `tests/ws.integration.test.ts` | реальный HTTP+WS сервер: создание комнаты, вход, host-only play/pause/seek, `sync:request`, `sync:force`, ошибки протокола, переподключение, закрытие после ухода хоста |

### Браузерный E2E (реальный Rutube iframe)

Требует установленный Microsoft Edge и запущенный `npm start`:

```powershell
node scripts/e2e-browser.mjs [videoId] [baseUrl]
```

Скрипт открывает два изолированных контекста Playwright (две независимые вкладки), создаёт комнату, входит гостем по ссылке, вставляет видео, кликает play/pause в реальном плеере ведущего, перематывает (полоса прогресса или стрелка клавиатуры) и проверяет по перехвату WebSocket-фреймов и строке диагностики, что гость получает те же `revision`/позиции и дрейф в пределах порога. Скриншоты складываются в `artifacts/`. Тест занимает 2–3 минуты, потому что перед контентом Rutube показывает рекламные прероллы, а посреди видео возможен midroll; на разных сетях и видео реклама может идти дольше, отсутствовать или вести себя иначе.

Последний прогон на `0c0c6fc1eee8c2c40019f94b492124ee` (`artifacts/e2e-final.log`): **34/34 проверок**. Фактические значения из лога: play ведущего на 0.01 c (rev3) → у гостя после собственного преролла цель/плеер совпали на 0:20 (дрейф −0.13 c); midroll у ведущего на 20.53 c → комната на паузе (rev4), после ролика возобновление с 20.53 (rev5); клик паузы на 23.82 c (rev6) → у обоих цель 0:23, дрейф 0.00/+0.01 c и не меняется 2.2 c; seek на 33.77 c (rev7) → у обоих цель 0:33, дрейф 0.00 c; кнопка «Синхронизировать» гостя → snapshot rev7, дрейф 0.00 c.

## Архитектура

```
Вкладка ведущего                        Вкладка гостя
┌───────────────────────┐               ┌───────────────────────┐
│ RoomController        │               │ RoomController        │
│ SyncEngine            │               │ SyncEngine            │
│ RoomSocket (WS)       │               │ RoomSocket (WS)       │
│ RutubeAdapter         │               │ RutubeAdapter         │
└─────┬─────────┬───────┘               └─────┬─────────┬───────┘
      │WS       │postMessage                  │WS       │postMessage
      │         ▼                            │         ▼
      │   [iframe rutube.ru]                 │   [iframe rutube.ru]
      └───────────────┬──────────────────────┘
                      ▼
        Node.js HTTP + WebSocket (`ws`)
        ├─ раздача dist/ и SPA-fallback
        ├─ POST /api/rooms, GET /api/health
        ├─ WS /ws: WsHub (валидация, rate limit, heartbeat)
        └─ RoomStore (в памяти) + roomReducer (чистые переходы)
```

- `src/shared/` — общий контракт клиента и сервера без DOM/Node API: `protocol.ts` (типы и валидация), `rutube.ts` (allowlist URL и сборка embed), `playback.ts` (позиция и порог коррекции), `clock.ts` (оценка серверного времени по RTT).
- `src/server/` — `app.ts` собирает HTTP+WS, `http.ts` (API, статика, защита от path traversal), `ws.ts` (соединения, лимит сообщений, ping-кадры), `rooms.ts` (комнаты, роли, токен, grace-таймеры), `roomReducer.ts`.
- `src/client/` — `main.ts` (роутинг), `session.ts` (`participantId` и `hostToken` в `sessionStorage`), `net/socket.ts` (переподключение), `room/RoomController.ts` (связка всего), `room/SyncEngine.ts` (применение состояния и коррекция дрейфа), `players/RutubeAdapter.ts` + `players/rutubeProtocol.ts` (Embed API Rutube), `ui/HomeView.ts`, `ui/RoomView.ts`.

### Протокол WebSocket (`/ws`, JSON)

| Направление | Сообщение | Примечание |
|---|---|---|
| C→S | `room:join {roomId, participantId, nickname, hostToken?}` | `hostToken` только у вкладки-создателя |
| C→S | `source:set {url}` | только ведущий; URL валидируется на сервере |
| C→S | `playback:intent {action: 'play'\|'pause'\|'seek', position}` | только ведущий |
| C→S | `sync:request` | гость: получить `room:snapshot` |
| C→S | `sync:force {position, playing}` | ведущий: разослать своё состояние |
| C→S | `ping {t0}` | оценка смещения часов |
| S→C | `room:joined {participantId, role, snapshot, serverNow}` | ответ на join |
| S→C | `room:snapshot {snapshot, serverNow}` | по `sync:request` или при переподключении |
| S→C | `room:playback {playback, source, revision, serverNow, force, sourceChanged}` | broadcast изменений |
| S→C | `room:presence {participants, hostId}` | вход/выход, роли, online |
| S→C | `room:closed {reason}` | `host_timeout` / `abandoned` |
| S→C | `room:error {code, message}` | `not_host`, `invalid_source`, `no_source`, `room_not_found`, `room_full`, `bad_message`, `bad_nickname`, `rate_limited` |
| S→C | `pong {t0, serverNow}` | ответ на ping |

Сервер — единственный источник истины. Время комнаты: `position` (секунды на момент `updatedAt`) + `playing`; актуальная цель = `position + (playing ? (serverNow − updatedAt)/1000 : 0)`. `revision` растёт при каждом изменении источника или воспроизведения.

### Роли и секреты

- `POST /api/rooms` возвращает `{roomId, hostToken}`; в `RoomStore` хранится только SHA-256 `hostToken`, в ссылку и в snapshot токен не попадает.
- Участник с токеном при входе получает роль `host`; прежняя вкладка ведущего (если жива) становится гостем. Без токена занять `participantId` ведущего нельзя.
- Гости не могут менять источник и управлять воспроизведением (проверка на сервере, не только в UI).

### Как устроена синхронизация

1. Адаптер Rutube слушает только сообщения с `origin === 'https://rutube.ru'` и `source === iframe.contentWindow`, команды шлёт в `https://rutube.ru`; DOM чужого iframe не читается.
2. `player:changeState` (`playing`/`pause`/`stopped`), скачок `player:currentTime` (нативная перемотка), `player:playComplete` → `RoomController` ведущего шлёт `playback:intent`.
3. Сервер применяет намерение, увеличивает `revision`, рассылает `room:playback` всем, включая ведущего. Ведущий своё же состояние к плееру не применяет.
4. `SyncEngine` гостя применяет состояние: play → seek к цели (лишь если расхождение > 0.75 с или переход) и `player:play`; pause → пауза и seek при расхождении > 0.25 с; раз в секунду — проверка дрейфа и корректирующий seek с cooldown 2.5 с.
5. Эхо: после собственных команд и на время применения состояния события плеера помечаются как эхо и не порождают новых намерений.
6. Autoplay: первый звук у гостя браузер может не дать без жеста — кнопка «Синхронизировать» у гостя сначала вызывает `play()` в обработчике клика, затем запрашивает snapshot.

## Ограничения и замечания

- Комнаты живут в памяти процесса: рестарт сервера их теряет; масштабировать на несколько процессов без Redis/БД нельзя.
- Rutube Embed API не даёт `playbackRate`, поэтому плавная подстройка скорости не используется — только пороговая перемотка.
- Реклама Rutube показывается каждым плеером отдельно и не отдаётся через API как часть таймлайна. Пока реклама идёт у ведущего, комната стоит на паузе; гости возвращаются к нужной позиции после окончания ролика. Собственный преролл гостя может задержать его вход в синхронизацию на десятки секунд.
- Реальный поток Rutube наблюдался в headless Edge: `changeState` использует `pause`, `advert`, `buffering`, `seeking/seeked`; `player:adError` приходит и при штатной рекламе, и при ложной тревоге. Адаптер учитывает оба случая. На других браузерах/версиях плеера последовательность может отличаться — проверяйте E2E на целевом окружении.
- Кнопка синхронизации у гостя не может запустить звук, если браузер запретил autoplay без жеста и гость нажал её не в первый раз — жест требуется на каждое новое воспроизведение после паузы.
- Публичный интернет: только за HTTPS/WSS reverse proxy; нужны лимиты/правила контента и модерация — вне MVP.
- `npm start` слушает `0.0.0.0` по умолчанию (доступен в локальной сети); для локальной проверки задайте `HOST=127.0.0.1`.
