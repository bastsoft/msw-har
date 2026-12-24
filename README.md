# msw-har

Утилита для генерации MSW-моков из HAR-файлов и OpenAPI-спецификаций. Преобразует записанный трафик (HAR) или описание API (OpenAPI 3.x) в структуру JSON-файлов и `handlers.js` с обработчиками [Mock Service Worker](https://mswjs.io/), которые можно поднять как единый сервер.

- [Генерация из HAR](#генерация-из-har) — записанный трафик → мок, повторяющий его шаг за шагом.
- [Генерация из OpenAPI](#генерация-из-openapi) — спецификация → мок с тестовыми данными и сценарием.

## Использование

```bash
# Интерактивный выбор источника из harDir (HAR или OpenAPI) и запуск пайплайна
npx msw-har -gen

# Прямой путь к HAR-файлу (тип определяется по префиксу имени)
npx msw-har source/jrpc_newbie-ea.har

# Прямой путь к OpenAPI-спецификации (.yaml, .yml или .json)
npx msw-har source/bananza-openapi.yaml

# Запуск сервера со всеми моками из mockDir
npx msw-har
```

### Справка

```bash
npx msw-har -h
```

## Конфигурация

В корне проекта создаётся файл **`msw-har.config.js`** — ES-модуль с `default export`.
например: 
```js
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default {
    type: {
        default: {
            entryRequestUrl: "/rpc",
            rpcMethod: true,
            sessionCookie: true,
            state: [
                {
                    name: "status",
                    type: "path",
                    path: "result.data.loan_application.status",
                    nullCheckMethods: ["getStatus"]
                }
            ]
        },
        fin: {
            entryRequestUrl: "/public_api",
            state: [
                {
                    name: "step",
                    type: "path",
                    path: "step",
                    value: "CpaClickStep",
                    initial: true
                }
            ]
        }
    },
    openapi: {
        // настройки моков из OpenAPI — см. раздел «Генерация из OpenAPI»
    },
    harDir: path.resolve(__dirname, "./e2e-test-results/har/"),
    mockDir: [
        path.resolve(__dirname, "./e2e/mock-data/"),
        path.resolve(__dirname, "./e2e/shared-mocks/"),
    ],
    // порт mock-сервера (по умолчанию 3002)
    port: 3002,
}
```

### Корневые поля

| Поле       | Тип          | По умолчанию | Описание                                                                 |
|------------|--------------|--------------|--------------------------------------------------------------------------|
| `type`     | `object`     | —            | Секция с конфигурациями по именам типов (для HAR). Каждое значение — объект типа. |
| `openapi`  | `object`     | —            | Секция с настройками моков из OpenAPI-спецификаций. См. [Генерация из OpenAPI](#генерация-из-openapi). |
| `harDir`   | `string`     | `./source`   | Папка с исходниками (HAR и OpenAPI) для интерактивного выбора (`-gen`).  |
| `mockDir`  | `string` \| `string[]` | `./mocks`  | Папка(и) для сгенерированных моков. При генерации моки сохраняются **в первую папку**; сервер читает моки из **всех** папок. При совпадении имён моков приоритет у первой папки. |
| `port`     | `number`     | `3002`       | Порт mock-сервера: целое число от 1 до 65535. |

## Генерация из HAR

Пайплайн: `unhar-rpc` → `reduplicates` → `create-handlers-msw` → `server-all`.

### Секция `type`

Объект, ключи которого — имена типов. Имя типа определяется по **префиксу имени HAR-файла** (часть до первого `_`). Например, файл `jrpc_newbie-ea.har` → тип `jrpc`. Если подходящего ключа нет — используется `type.default`.

### Формы моков для сервера

Сервер поднимает моки двух форм — имя мока монтируется как URL-префикс `/<имя-мока>/...`:

1. **Папка с `handlers.js`** — стандартный сгенерированный из HAR мок:

   ```
   mocks/bank-api/
   ├── calling-order.json
   ├── handlers.js
   └── v1/...json
   ```

2. **Одиночный js-файл** в папке моков — кастомный/переопределённый мок:

   ```
   mock-data/du-fatality.js
   ```

   Имя мока берётся из имени файла (без расширения). Файл должен экспортировать
   `handlers` — так же, как сгенерированный `handlers.js`. Обычно такой файл импортирует
   базовые `handlers` из сгенерированного мока и добавляет свои хендлеры **перед** ними
   (`spread` базовых — в конце массива): первый подходящий MSW-хендлер отвечает,
   поэтому переопределение перехватывает базовые вызовы.

   Примеры: `mock-data/discount/handlers.js`, `mock-data/du-fatality.js`.

Имя типа можно также передать явно флагом `-type` при запуске скриптов напрямую.

#### Выбор типа

```mermaid
flowchart TD
    A[HAR-файл: fin_loan.har] --> B[Префикс: fin]
    B --> C{type.fin существует?}
    C -- Да --> D[Использовать type.fin]
    C -- Нет --> E[Использовать type.default]
```

### Параметры типа

Каждый тип (значение в секции `type`) поддерживает следующие поля:

#### `entryRequestUrl`

- **Тип:** `string`
- **Обязательно:** да

Базовый URL, по которому фильтруются запросы из HAR. Только запросы, URL которых содержит это значение, попадают в моки.

```js
entryRequestUrl: "/rpc"         // JSON-RPC endpoint
entryRequestUrl: "/public_api"  // REST API endpoint
```

#### `rpcMethod`

- **Тип:** `boolean`
- **По умолчанию:** `false`

Включает режим JSON-RPC. Когда `true`:

- Запросы группируются не только по URL, но и по полю `method` в теле запроса (json-rpc method).
- В обработчиках появляется парсинг `request.json()` и проверка `body.method === "..."`.
- При дедупликации из тел запросов и ответов удаляется поле `id` (json-rpc идентификатор).

```js
rpcMethod: true   // JSON-RPC: /rpc с body.method
rpcMethod: false  // REST: разные URL для разных запросов
```

#### `sessionCookie`

- **Тип:** `boolean`
- **По умолчанию:** `false`

Включает поддержку сессий через cookie `mock-session`. Каждая сессия имеет независимое состояние `state`. Когда `false` — используется единый глобальный `state` без изоляции.

При `true` в `handlers.js` генерируется:
- `Map` сессий, keyed by `sessionId`
- Функция `getSession(request)` — читает `x-mock-session` из заголовков или создаёт новую сессию
- Функция `respond(json, sessionId)` — добавляет `x-mock-session` в заголовки ответа
- Сервер (`server-all.js`) автоматически преобразует cookie ↔ заголовок

```js
sessionCookie: true   // каждая сессия — независимое состояние
sessionCookie: false  // единое глобальное состояние
```

#### `checkRaceCondition`

- **Тип:** `[number, number] | undefined`
- **По умолчанию:** `undefined` (без задержки)

Добавляет случайную задержку перед возвратом ответа в каждом обработчике для симуляции race condition. Значения — секунды: `[min, max]`.

```js
checkRaceCondition: [0, 4]  // случайная задержка 0–4 секунды
```

#### `state`

- **Тип:** `Array<StateConfig>`
- **По умолчанию:** `[]`

Массив описаний переменных состояния. Позволяет разводить дубликаты запросов по контексту: один и тот же запрос может вернуть разные ответы в зависимости от текущего состояния (статус заявки, факт авторизации и т.д.).

Поддерживается два типа состояния:

---

##### `type: "path"` — значение из ответа

Читает значение по dot-нотации из тела ответа и использует его как переменную состояния. При смене значения — предыдущей записи в `calling-order.json` добавляется команда `set_<name>` (ответ текущего запроса переводит приложение в новое состояние).

| Поле                | Тип       | Описание                                                                                          |
|---------------------|-----------|--------------------------------------------------------------------------------------------------|
| `name`              | `string`  | Имя переменной состояния (используется в условиях `state.<name>`).                              |
| `type`              | `string`  | `"path"`                                                                                         |
| `path`              | `string`  | Dot-нотация пути в теле ответа, например `"result.data.loan_application.status"`.               |
| `value`             | `any`     | Начальное значение. Используется только если `initial: true`.                                    |
| `initial`           | `boolean` | Если `true` — состояние инициализируется значением `value`. Если `false` — начинается как `null`. |
| `defaultValue`      | `any`     | `null` | Значение по умолчанию. Используется, если `initial` не задан (`false`) — состояние стартует с него вместо `null`. Если `initial: true` — приоритет у `value`. |
| `nullCheckMethods`  | `string[] \| null` | Список rpc-методов, для которых обновление состояния разрешено даже если значение по пути `null`. Для остальных методов `null` игнорируется. Защищает от ложных сбросов состояния, когда метод возвращает `null` в ответе. |

```js
{
    name: "status",
    type: "path",
    path: "result.data.loan_application.status",
    nullCheckMethods: ["getStatus"]
}
```

> `nullCheckMethods`: если ответ метода `getRates` содержит `null` по пути `result.data.status`, состояние **не** сбросится. Но если `getStatus` вернёт `null` — состояние обновится на `null`, т.к. метод входит в список.

##### `defaultValue` — значение по умолчанию

По умолчанию состояние типа `path` стартует со значением `null`. Если заявка уже находится в конкретном статусе с самого начала (например `"transfer_type"`), задайте `defaultValue` — тогда `initialState` в сгенерированном `handlers.js` будет содержать этот статус, а не `null`:

```js
{
    name: "status",
    type: "path",
    path: "result.data.loan_application.status",
    nullCheckMethods: ["getStatus"],
    defaultValue: "transfer_type"
}
```

> `initialState` будет `{ status: "transfer_type" }`. Если задан `initial: true`, приоритет у `value`.

---

##### `type: "rpcMethodTrigger"` — переключение по RPC-методу

Устанавливает переменную состояния, когда приходит запрос с определённым JSON-RPC методом. Команда `set_<name>` устанавливается на самой триггер-записи (а не на предыдущей, как у `path`).

| Поле        | Тип       | По умолчанию | Описание                                                            |
|-------------|-----------|--------------|---------------------------------------------------------------------|
| `name`      | `string`  | —            | Имя переменной состояния.                                          |
| `type`      | `string`  | —            | `"rpcMethodTrigger"`                                               |
| `rpcMethod` | `string`  | —            | Имя JSON-RPC метода, который переключает состояние.                |
| `value`     | `any`     | `true`       | Значение, которое устанавливается при срабатывании триггера.       |
| `initial`   | `any`     | `false`      | Начальное значение переменной.                                     |

```js
{
    name: "auth",
    type: "rpcMethodTrigger",
    rpcMethod: "auth",
    value: true,
    initial: false
}
```

> После запроса с `body.method === "auth"` переменная `state.auth` становится `true`. Все последующие записи получают `state.auth: true` в `calling-order.json`, что позволяет возвращать разные ответы для авторизованных и неавторизованных запросов.

---

### Как работает `state` в генерируемых обработчиках

Сгенерированный `handlers.js` содержит цепочку `if`-условий для каждого варианта ответа:

```js
if (state.status === "DRAFT" && body.method === "getRates") {
    const json = (await import("./rates/post/getRates/response-result-1.json", { with: { type: "json" } })).default;
    state.status = "APPROVED";
    return respond(json, sessionId);
}
if (state.status === "APPROVED" && body.method === "getRates") {
    const json = (await import("./rates/post/getRates/response-result-2.json", { with: { type: "json" } })).default;
    return respond(json, sessionId);
}
```

Условие строится из:
- **state-проверок** — `state.<name> === <value>` (все поля `state` в `calling-order.json`, кроме `set_*`)
- **rpcMethod-проверки** — `body.method === "..."` (если включён `rpcMethod: true`)

После срабатывания условия выполняются **set-команды** — `state.<name> = <value>` (поля `set_<name>` из `calling-order.json`).

---

## Генерация из OpenAPI

Пайплайн: `unopenapi` → `create-handlers-openapi` → `server-all`.

Источник — спецификация OpenAPI 3.x (`.yaml`, `.yml`, `.json`). Вид источника определяется по расширению файла, поэтому HAR- и OpenAPI-моки живут в одной папке `mockDir` и поднимаются одним сервером. **Имя мока** — имя файла без расширения: `source/bananza-openapi.yaml` → `mocks/bananza-openapi/` → `http://localhost:3002/bananza-openapi/...`.

### Что генерируется

```
mocks/bananza-openapi/
├── operations.json            # манифест: порядок операций, файлы, path-параметры
├── handlers.js                # MSW-хендлеры по одному на операцию
└── <operationId>/             # папка операции
    ├── request.json           # пример тела запроса (если оно есть)
    ├── response-200.json      # тело ответа для каждого кода из спецификации
    └── response-422.json      # не-json типы (text/plain, text/html) — response-<код>.txt
```

- Параметры пути конвертируются: `/api/v1/applications/{application_id}` → MSW-путь `/api/v1/applications/:application_id`.
- По умолчанию операция отвечает **первым 2xx-ответом в порядке спецификации** (для `createApplication` это `201`, а не `200`).
- Коды без тела (`204`) уходят пустым ответом с этим статусом.
- Генерация **детерминирована**: одно и то же имя мока даёт байт-в-байт те же фикстуры, добавление операции в спецификацию не меняет данные других.

### Тестовые данные

Тела ответов и запросов генерируются по схемам через [@faker-js/faker](https://fakerjs.dev/guide/) — русская локаль для имён, городов и текстов, латиница для адресов и доменов. Приоритет источников значения:

1. `const` — единственное допустимое значение (пример, противоречащий `const`, невалиден по схеме);
2. `examples` / `example` — первое значение;
3. `enum` — **первое** значение;
4. `default`;
5. генерация faker'ом: `format` → имя свойства → `pattern` → тип.

Из схем поддерживаются `allOf` (слияние), `oneOf`/`anyOf` (первая не-`null` ветка), `type` массивом (`[string, "null"]` → `string`), локальные ссылки `$ref` (внешние — ошибка).

| Что в схеме | Что получится |
|-------------|---------------|
| `format: uuid` | uuid; для свойства с одним именем (`application_id`) — **общий** во всех ответах мока |
| `format: date-time`, `date` | дата в будущем от фиксированной точки (не зависит от дня генерации) |
| `format: email`, `uri`, `ipv4` | адрес, домен на латинице |
| `pattern` | строка по регулярному выражению: классы с диапазонами и кириллицей, `\d` `\w` `\s`, группы, чередования, квантификаторы. Заглядывания пропускаются, ссылки на группы и `\p{...}` не поддерживаются. Результат всегда проверяется через `new RegExp(pattern)` |
| имя свойства | `email` → почта, `*_id` → uuid, `city`/`settlement`/`*_place` → город, `first_name`/`name` → имя, `last_name`/`surname` → фамилия, `message`/`description` → предложение |
| `minimum`/`maximum` | случайное число в границах; без границ — по имени (`amount` 100–100000, `*_seconds` 1–60, иначе 1–1000) |
| `boolean` без значений | `false` |
| `maxItems: 0` | `[]` |

Сгенерированные фикстуры можно править руками — но только до следующей генерации: она перезаписывает файлы. Чтобы значение не затиралось, задайте его через `state` (см. ниже) — `initial` подменяет значение в ответах и не зависит от фикстур.

### Настройки мока в конфиге

Секция `openapi` конфига: `openapi.default` применяется ко всем спецификациям, подсекция с именем мока перекрывает её по верхнеуровневым ключам.

```js
openapi: {
    default: { checkRaceCondition: [0, 1] },
    "bananza-openapi": {
        sessionCookie: true,
        state: [
            { name: "application_id", generate: "uuid" },
            { name: "token", generate: "uuid" },
            { name: "status", initial: "draft" },
            { name: "next_step", initial: "phone_verification" },
            { name: "outcome", initial: null },
            { name: "poll_after_seconds", initial: 2 },
            { name: "subscription", initial: null }
        ],
        operations: {
            verifyPhoneCode: { set: { status: "collecting", next_step: "passport" } },
            savePassport: { set: { next_step: "address" } },
            saveAddress: { set: { next_step: "additional_info" } },
            saveAdditionalInfo: { set: { next_step: "payment_card" } },
            savePaymentCard: { set: { status: "routing", next_step: null } },
            getApplication: {
                when: { status: "routing" },
                set: [
                    {},
                    { status: "completed", outcome: "approved", next_step: null, poll_after_seconds: null }
                ]
            }
        }
    }
}
```

#### `sessionCookie`

- **Тип:** `boolean`, по умолчанию `false`

Тот же смысл, что и для HAR: при `true` каждая сессия (cookie `mock-session` ↔ заголовок `x-mock-session`) имеет собственное состояние. Для пошаговых API это важно: параллельные e2e-тесты не мешают друг другу.

#### `checkRaceCondition`

- **Тип:** `[number, number] | undefined`, по умолчанию без задержки

Как и для HAR: случайная задержка в секундах `[min, max]` перед ответом — для проверки состояния загрузки.

#### `state`

- **Тип:** `Array<{ name: string, initial?: any, generate?: "uuid" }>`, по умолчанию `[]`

Переменные состояния. **Имя — это dot-путь** к полю тела ответа (`status`, `subscription.attempt_status`). В каждом ответе операции значение по этому пути **подменяется текущим значением состояния**, если такой путь в теле есть.

| Поле       | Описание                                                                                   |
|------------|--------------------------------------------------------------------------------------------|
| `name`     | Dot-путь поля в теле ответа.                                                               |
| `initial`  | Начальное значение (по умолчанию `null`).                                                  |
| `generate` | `"uuid"` — своё значение для каждой сессии (`crypto.randomUUID()`).                       |

Отсюда два применения:
- **сценарий** — `status`/`next_step`, которые меняют команды `operations`;
- **статическое переопределение** фикстуры без правки файлов — `{ name: "poll_after_seconds", initial: 2 }`.

#### `operations`

- **Тип:** `{ [operationId]: { when?: object, set?: object | object[] } }`

Команды изменения состояния после **успешного** (2xx) ответа операции. Ответ самой операции уже отражает новое состояние.

| Поле   | Тип                       | Описание                                                                                   |
|--------|---------------------------|--------------------------------------------------------------------------------------------|
| `set`  | `object` или `object[]`   | Присваивания `путь: значение`. Массив — сценарий по вызовам: каждый вызов применяет следующий шаг, последний повторяется. |
| `when` | `object`                  | Условие на текущее состояние (все пары `путь: значение` должны совпасть). Без совпадения команды не применяются и счётчик шагов не двигается. |

Ключ — `operationId` из спецификации. Операции без `operationId` получают слаг из метода и пути; при дубликате имени к нему добавляется `-2`, `-3`.

### Как это работает в рантайме

Каждый хендлер — одна строка, вся логика в общей функции `respondOperation`:

```js
http.put("/api/v1/applications/:application_id/passport", (options) => respondOperation("savePassport", options))
```

1. **Заголовок `x-mock-status`** (необязательный) — вернуть вместо ответа по умолчанию фикстуру с этим кодом (`422`, `409`, `503`…). Для кода, которого нет в спецификации у этой операции, — `400` с пояснением. Позволяет проверять обработку ошибок, не меняя логику мока. Ошибочные ответы состояние не меняют.
2. **Параметры пути, связанные с состоянием.** Если у операции есть параметр `{application_id}` и в `state` есть переменная с тем же именем, запрос с чужим значением получает `404` (или `400`, если описан только он) из фикстур спецификации. Так сессия не читает чужую заявку.
3. **Команды** — при успехе применяются `set`/`when` операции.
4. **Подмена состояния** — в тело ответа по путям из `state` подставляются текущие значения (только существующие пути).
5. **Ответ** — с кодом из спецификации и исходным `content-type`.

#### Экспорты handlers.js

Для переопределения в одиночных моках (`mock-data/*.js`, [см. выше](#формы-моков-для-сервера)) — те же, что у HAR-моков:
- при `sessionCookie: true` — `handlers`, `getSession`, `respond`, `initialState`;
- иначе — `handlers`, `state`, `respond`, `initialState`.

`respond(json, sessionId, status)` — третий аргумент добавлен относительно HAR-версии, чтобы переопределение могло вернуть нужный код.

#### Чего мок не делает

- Не проверяет тело запроса и заголовок `Authorization` по схеме: любой токен принимается, ошибки валидации (`422`) запрашиваются заголовком `x-mock-status`.
- Не знает предусловий операций из описаний (`409`, если шаг не по порядку) — это задаётся командами `when`/`set` или переопределением.
- Не подставляет динамические значения в фикстуры (ссылку с токеном банка и т.п.) — для этого есть переопределения в `mock-data/*.js`.

### Скрипты напрямую

```bash
node src/unopenapi.js ./source/bananza-openapi.yaml -mocks-dir ./mocks/bananza-openapi
node src/create-handlers-openapi.js ./mocks/bananza-openapi -conf ./msw-har.config.js -mock bananza-openapi
```

`unopenapi.js` пишет фикстуры и `operations.json`; `create-handlers-openapi.js` по ним и секции `openapi` конфига (`-mock` — имя мока, по умолчанию — имя папки) собирает `handlers.js`.


