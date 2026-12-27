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
- Поиск видео Rutube в комнате (только у ведущего) — выпадающий список под строкой «Поиск на Rutube», как подсказки в поиске YouTube. Минимум **3 символа** (короче — подсказка «Введите хотя бы 3 символа для поиска», запрос на сервер не уходит); каждый новый символ с дебаунсом 300 мс отменяет прошлый запрос и обновляет список; Enter/повторный клик по строке открывают уже найденный список без нового запроса. Список — оверлей (`position: absolute` внутри `.search-box`, `max-height: min(420px, 60vh)`, собственная прокрутка): страница не растёт, соседние блоки не сдвигаются, а список ложится поверх них. Клик по свободной области сайта (вне строки и списка) закрывает список, повторный клик по строке — открывает снова; Escape тоже закрывает. Строка списка: обложка 16:9 с длительностью слева, справа **полное название** (перенос по словам, без многоточия) и **название канала строкой ниже**. Прокрутка списка до низа догружает следующую страницу (12 → 24 без дублей). Клик по строке включает видео у всей комнаты тем же путём `source:set`, что и вставленная ссылка. Браузер ходит не в rutube.ru (там нет CORS), а в наш прокси `GET /api/rutube/search?query=&page=&pageSize=` (есть и в Worker, и в Node-сервере).
- Локальный пропуск рекламы (по желанию, у каждого устройства свой): переключатель «Локальный пропуск рекламы» в комнате запоминается в `sessionStorage` и не уходит в комнату. Когда плеер Rutube присылает `player:adSkippableStateChange` (появилась кнопка «Пропустить»), адаптер шлёт недокументированную команду `player:skipAd` и ролик завершается сразу. Работает для прероллов и midroll; команда повторяется каждые 600 мс, пока ролик идёт, но не дольше 30 с от появления «Пропустить» (живой Rutube сначала показывает кнопку с обратным отсчётом и принимает команду только по его истечении); потом ролик просто досматривается. Пока реклама идёт, поверх этого плеера показывается оверлей «Реклама идёт только у вас…», не перекрывающий нижнюю плашку и кнопку «Пропустить».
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

**Живой сайт:** https://spahomov196-debug.github.io/CoViewing/
**Бэкенд:** https://coviewing.spahomov196.workers.dev (Cloudflare Workers + Durable Objects)

| Что | Где |
|---|---|
| Фронтенд (статика) | GitHub Pages, workflow `.github/workflows/deploy-pages.yml`, собирается из `main` |
| Создание комнат `/api/rooms`, `/api/health`, прокси поиска `/api/rutube/search` | Worker `coviewing` (`worker/index.ts`) |
| Состояние комнаты и WebSocket `/ws?room=<id>` | Durable Object `RoomDO` (`worker/room-do.ts`), по одному объекту на комнату |
| Переменные сборки на GitHub | `VITE_API_BASE=https://coviewing.spahomov196.workers.dev`, `VITE_WS_URL=wss://coviewing.spahomov196.workers.dev/ws` |
| Настройки воркера | `worker/wrangler.toml`: `ALLOWED_ORIGINS=https://spahomov196-debug.github.io`, `HOST_GRACE_MS=120000`, `EMPTY_GRACE_MS=60000`, `MAX_PARTICIPANTS=16` |

### Вариант A — Cloudflare Workers + Durable Objects (используется сейчас)

`wrangler.toml` лежит в `worker/`, точка входа — `worker/index.ts`, миграция создаёт SQLite-класс `RoomDO`, биндинг `ROOMS`. Команды (нужен `wrangler` 4.x; при установленном пакете — `npm run dev:worker` / `npm run deploy:worker`):

```powershell
npx wrangler dev --config worker/wrangler.toml --port 8790        # локальный workerd, без облака
npx wrangler deploy --config worker/wrangler.toml                # публикация на https://coviewing.<sub>.workers.dev
$env:WORKER_BASE='https://coviewing.spahomov196.workers.dev'; npm run test:worker   # интеграция против живого воркера
```

Что важно знать про архитектуру воркера:

- Одна комната = один Durable Object (`idFromName(roomId)`); состояние комнаты (`RoomState`: участники, `source`, `playback`, `revision`, хеш `hostToken`) хранится в `ctx.storage` и переживает гибернацию.
- WebSocket-соединения принимаются через `ctx.acceptWebSocket()` (Hibernation API), чтобы спящий DO не будился без сообщений; `webSocketClose` обязан закрыть серверный конец сокета (`ws.close(code, reason)`), иначе клиент ждёт таймаута — это исправлено и проверено тестом.
- Клиент подключается к `/ws?room=<id>`; Node-сервер этот query игнорирует (один хаб на все комнаты), а Worker по нему выбирает DO. Несовпадение `roomId` в `room:join` с параметром `?room=` отклоняется.
- Протокол и правила (host-only play/pause/seek, `sync:request`, `sync:force`, `room:presence`, `room:errоr` с кодами `not_host`, `room_not_found`, `bad_message`, `rate_limited` и т.д.) перенесены из `src/server/rooms.ts` в чистую логику `worker/roomCore.ts` без Node-API; её можно гонять обычным `node --test`.
- Таймеры: `alarm()` в DO отвечает за закрытие комнаты после grace-периода ушедшего хоста (`host_timeout`) и удаление пустой комнаты (`abandoned`).
- CORS и фильтр Origin: Worker отдаёт `Access-Control-Allow-Origin` только на `ALLOWED_ORIGINS` и пускает WebSocket с same-origin, `ALLOWED_ORIGINS` и без `Origin` (не-браузерные клиенты); чужой сайт получает 403 до upgrade.

Замеры на живом воркере (`scripts/measure-worker.mjs`): холодное открытие WebSocket после `POST /api/rooms` — ~10 с (подъём нового DO и V8-изолята), тёплый обмен `playback:intent` → рассылка обоим — ~120 мс.

### Вариант B — один Node-процесс (Render / Railway / VPS)

`render.yaml` описывает web-сервис `coviewing-server`: `npm ci --include=dev && npm run build`, старт `npm start`, health-check `/api/health`, бесплатный план. После деплоя сайт доступен по адресу вида `https://coviewing-server.onrender.com` — это и фронтенд, и WebSocket на одном origin, `ALLOWED_ORIGINS` не нужен. Ограничения бесплатного Render: сервис засыпает без трафика (первый заход 30–60 с), комнаты в памяти теряются при рестарте, WebSocket может обрываться при засыпании. Запуск локально: `npm run build && npm start` → http://localhost:8787.

### Раздельный хостинг: фронтенд на GitHub Pages + бэкенд отдельно

`.github/workflows/deploy-pages.yml` на каждый push в `main` собирает клиент с `BASE_PATH=/<repo>/` и публикует `dist/` на GitHub Pages: `https://<user>.github.io/<repo>/`. Ссылка-приглашение получается вида `https://<user>.github.io/<repo>/room/<ID>`; прямой заход по ней на Pages обслуживается `404.html`, который сгенерирован под фактический base и переписывает адрес в `/?p=room/<ID>`.

На Pages работает только статика, поэтому бэкенд нужен отдельно (сейчас это Worker из варианта A; также подойдёт `render.yaml` или свой VPS). Переменные сборки задаются в GitHub: Settings → Secrets and variables → Actions → Variables:

- `VITE_API_BASE` = `https://<бэкенд>` (без завершающего слэша);
- `VITE_WS_URL` = `wss://<бэкенд>/ws` (клиент сам добавит `?room=<id>` к каждой комнате).

На бэкенде заведите `ALLOWED_ORIGINS=https://<user>.github.io` (origin без пути и слэша) — тогда `/api/rooms` отвечает CORS-заголовком только этому сайту, а WebSocket принимает same-origin, Pages-origin и не-браузерные клиенты без `Origin`; чужой сайт получает 403 до upgrade. Без `ALLOWED_ORIGINS` фильтр Origin выключен, а CORS-заголовки не выдаются — браузер с Pages не сможет создать комнату (`POST /api/rooms`), так что для раздельного хостинга переменная обязательна.

Проверка собранного под Pages фронтенда без деплоя:

```powershell
$env:BASE_PATH='/CoViewing/'; $env:VITE_API_BASE='https://coviewing.spahomov196.workers.dev'; $env:VITE_WS_URL='wss://coviewing.spahomov196.workers.dev/ws'; npm run build
```

В `dist/index.html` пути ассетов станут `/CoViewing/assets/...`, рядом появятся `404.html` и `.nojekyll`. Переменные сборки читаются из `import.meta.env` в `src/client/config.ts`; при обычном `npm run build` (без `BASE_PATH`) клиент ходит на тот же origin.

Production-режим GitHub Pages (`room/<ID>` отдаёт 404 и редиректит `404.html`) и раздельный хостинг проверены локально (статика под `/CoViewing/`, бэкенд на 8790, `ALLOWED_ORIGINS` включает `http://127.0.0.1:8791`): `node scripts/e2e-browser.mjs 0c0c6fc1eee8c2c40019f94b492124ee http://127.0.0.1:8791/CoViewing/` → 34/34 (`artifacts/e2e-pages-build.log`).

Живой сценарий на настоящем сайте с воркером Cloudflare: `node scripts/e2e-browser.mjs 0c0c6fc1eee8c2c40019f94b492124ee https://spahomov196-debug.github.io/CoViewing/` → **34/34** (`artifacts/e2e-live-final.log`, коммит `3e1daef`): комната `8oruEmIIPF3e`; play ведущего на 0.02 c → `room:playback` rev3 у гостя; после его преролла дрейф −0.13 c (цель 0:20 · плеер 0:20); пауза ведущего на 23.53 c → rev6, за 2.2 c цель и позиции не меняются (host 0:23 дрейф 0.00 c, guest 0:23 дрейф +0.02 c); перемотка `ArrowRight` до 33.46 c → rev7, плеер гостя 0:33, дрейф 0.00 c; кнопка «Синхронизировать» → snapshot rev7, дрейф 0.00 c.

На этом живом прогоне всплыл и исправлен реальный дефект: если у гостя во время паузы комнаты заканчивался его собственный рекламный блок Rutube, плеер сам возобновлял воспроизведение (цель 0:23, плеер гостя 0:27). Теперь `SyncEngine.tick()` при `playing: false` возвращает такой плеер на паузу в целевую точку (с `resumeCooldown` против частых команд); регрессия покрыта тестом `tick: комната на паузе, а плеер гостя сам заиграл после рекламы` в `tests/syncEngine.test.ts`.

Локальный пропуск рекламы проверяется скриптом `node scripts/e2e-adskip.mjs [baseUrl]` (по умолчанию `http://127.0.0.1:8787`, для подпапки Pages — `https://spahomov196-debug.github.io/CoViewing/`): оба участника включают переключатель «Локальный пропуск рекламы», ведущий запускает видео, и по перехвату `postMessage` от Rutube видно, что после события `player:adSkippableStateChange` ролик завершается сразу. Живой прогон на коммите `c8ce653` (`https://spahomov196-debug.github.io/CoViewing/`, бандл `index-D5cXkjuw.js`): **16/16**, комната `lN_xk3Larak0`, `host/preroll1: skipped 33 мс, host/preroll2: skipped 28 мс`, оверлей «Реклама идёт только у вас…» показан только во время рекламы, у гостя цель/плеер совпали на 0:20 (дрейф −0.02 с), настройка в ссылку и протокол не попадает. Локальный прогон на Node-сервере (`http://127.0.0.1:8787`): **16/16**, `host/preroll1: skipped 46 мс, host/preroll2: skipped 35 мс` (лог `artifacts/e2e-adskip-local.log`).

Поиск Rutube проверяется скриптом `node scripts/e2e-search.mjs [baseUrl] [query]` (по умолчанию `http://127.0.0.1:8787`, для Pages — `https://spahomov196-debug.github.io/CoViewing/`): ведущий вводит запрос, скрипт проверяет, что поиск виден только ведущему, что 2 символа не дают запроса и показывают подсказку про 3 символа, что ввод целой фразы даёт один запрос (дебаунс), что список — абсолютный оверлей: высота страницы и позиция блока поиска и участников не меняются, а прямоугольник списка перекрывает `.player-frame`; что у всех строк загрузились обложки 16:9 слева, название показано полностью (без `ellipsis`/`nowrap`) и канал стоит строкой ниже; прокрутка списка догружает 12 → 24 без дублей и страница не растёт; клик по свободной области закрывает список, клик по строке открывает его снова без нового запроса; новый символ запускает новый поиск и обновляет список; клик по строке шлёт `source:set` и оба iframe получают выбранное видео; ошибка бэкенда (502) показывается текстом, список закрыт. Живой прогон (`https://spahomov196-debug.github.io/CoViewing/`): **33/33** (см. `artifacts/e2e-search-live.log`), локальный на Node-сервере — **33/33** (`artifacts/e2e-search-local.log`).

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
npm test           # 119 тестов: unit + WS-интеграция на Node-сервере + RoomCore воркера + поиск Rutube, без браузера и сети
npm run typecheck  # tsc --noEmit (включая worker/)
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
| `tests/workerRoom.test.ts` | `worker/roomCore.ts` (логика Durable Object без Node-API): тот же контракт комнат и `hostToken`, лимиты, grace-периоды и `nextDeadline()` для alarm |
| `tests/deploy.test.ts` | CORS по `ALLOWED_ORIGINS` для `/api/rooms`, фильтр Origin на `/ws` (same-origin/Pages/чужой 403), `wsUrl` с `?room=<id>` |
| `tests/search.test.ts` | `src/shared/search.ts`: нормализация фразы, границы page/pageSize, allowlist обложек `*.rtbcdn.ru` (только https), фильтрация скрытых/удалённых/запароленных/18+ и дублей, формат длительности, embed-ссылка карточки; `proxyRutubeSearch` с подменённым fetch — 400 без сети, 200, 502/504 |
| `tests/searchHttp.test.ts` | `GET /api/rutube/search` на реальном Node-сервере: 400 на короткий запрос и плохую страницу, 200 с нормализованным телом и `Cache-Control: max-age=60`, CORS для Pages-origin, 502 при сбое Rutube, preflight |
| `tests/workerWs.integration.test.ts` | (вне `npm test`, нужен `WORKER_BASE`) живой или локальный воркер: `/api/health` и `/api/rooms` с CORS, **живой `GET /api/rutube/search`** (валидация, CORS, карточки с id/названием/каналом/https-обложкой), WS `/ws?room=<id>`: play/pause/seek хоста → гостю, гостю `not_host`, `sync:request`, несуществующая комната и мусорный id |

### Браузерный E2E (реальный Rutube iframe)

Требует установленный Microsoft Edge; `baseUrl` — запущенный сервер (`npm start` → `http://127.0.0.1:8787`) или живой сайт (`https://spahomov196-debug.github.io/CoViewing/`), для подпапки Pages в `baseUrl` указывается полный путь с завершающим слэшем:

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
        ├─ POST /api/rooms, GET /api/health, GET /api/rutube/search?query=&page=&pageSize=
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
- Поиск видео идёт через публичный, но недокументированный API `rutube.ru/api/search/video/` и зависит от доступности Rutube: при сбое Rutube прокси отвечает 502 с текстом ошибки (UI показывает его пользователю). На бессмысленный запрос Rutube отдаёт «похожие» видео, а не пустой список, поэтому «Ничего не нашлось» на практике почти не встречается. Прокси ходит только на `rutube.ru` (allowlist, без пользовательских URL), отдаёт обложки только с `*.rtbcdn.ru` по https, отбрасывает скрытые/удалённые/запароленные/18+ и дубли; результаты кэшируются на 60 с. Картинки обложек грузит уже браузер пользователя (с `referrerpolicy=no-referrer`).
- Локальный пропуск рекламы опирается на недокументированные `player:adSkippableStateChange` и `player:skipAd`: Rutube может их изменить или убрать, тогда переключатель становится безвредным no-op (ролики досматриваются как раньше). API-метода «отключить рекламу» у Embed API нет; URL-параметры (`noAd=1`, `ads=0`, `advert=0` и т.п.) проверены — не помогают. Пропуск не влияет на других участников: команда уходит только в собственный iframe. Проверено на видео `0c0c6fc1eee8c2c40019f94b492124ee` (прероллы и midroll).
- Реальный поток Rutube наблюдался в headless Edge: `changeState` использует `pause`, `advert`, `buffering`, `seeking/seeked`; `player:adError` приходит и при штатной рекламе, и при ложной тревоге. Адаптер учитывает оба случая. На других браузерах/версиях плеера последовательность может отличаться — проверяйте E2E на целевом окружении. В живом Rutube `player:adSkippableStateChange` приходит с появлением кнопки «Пропустить N»; пока идёт обратный отсчёт, `player:skipAd` игнорируется, поэтому адаптер повторяет команду (наблюдалось завершение ролика через 30–48 мс, если отсчёт уже истёк, и через ~2,8 с, если ещё шёл). Не все показы рекламы Rutube бывают пропускаемыми: один живой прогон E2E получил ролики, для которых `player:adSkippableStateChange` не приходил вовсе (15/16 — скрипт тогда отмечает, что проверка пропуска не применима; после этого в E2E скорректированы отчёты, логика продукта не менялась).
- Кнопка синхронизации у гостя не может запустить звук, если браузер запретил autoplay без жеста и гость нажал её не в первый раз — жест требуется на каждое новое воспроизведение после паузы.
- Публичный интернет: только за HTTPS/WSS reverse proxy; нужны лимиты/правила контента и модерация — вне MVP.
- `npm start` слушает `0.0.0.0` по умолчанию (доступен в локальной сети); для локальной проверки задайте `HOST=127.0.0.1`.
