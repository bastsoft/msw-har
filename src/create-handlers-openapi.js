import fs from "node:fs";
import path from "node:path";
import { baseName, fail, getFlag, loadOpenapiConfig, readJsonFile } from "./openapi-config.js";

/**
 * Фикстуры мока из OpenAPI (operations.json) + настройки из msw-har.config.js
 * → handlers.js с MSW-хендлерами.
 *
 * Запуск:
 *   node src/create-handlers-openapi.js ./mocks/bananza-openapi -conf ./msw-har.config.js -mock bananza-openapi
 */

/**
 * Путь спецификации `/api/v1/applications/{application_id}` → путь MSW
 * `/api/v1/applications/:application_id`.
 *
 * @param {string} routePath
 * @returns {string}
 */
const toMswPath = (routePath) => routePath.replace(/\{([^}]+)\}/g, ":$1");

/**
 * Объект как JS-литерал в стиле сгенерированного кода: без кавычек у ключей-идентификаторов.
 *
 * @param {object} object
 * @returns {string}
 */
const toObjectLiteral = (object) => {
    const lines = Object.entries(object).map(([key, value]) => (
        `    ${/^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key)}: ${JSON.stringify(value)}`
    ));
    return lines.length === 0 ? "{}" : `{\n${lines.join(",\n")}\n}`;
};

/**
 * Начальное значение переменной состояния.
 *
 * @param {object} entry — запись из `state` конфига
 * @returns {*}
 */
const getInitialValue = (entry) => {
    if (entry.initial !== undefined) {
        return entry.initial;
    }
    return entry.generate === "uuid" ? undefined : null;
};

/**
 * Нормализация настройки операции: `set` — объект (каждый вызов) или массив
 * объектов (по очереди на каждый вызов, последний повторяется).
 *
 * @param {object} settings — `operations.<operationId>` из конфига
 * @returns {{when?: object, commands: Array<object>}}
 */
const normalizeCommands = (settings) => ({
    when: settings.when,
    commands: Array.isArray(settings.set) ? settings.set : [settings.set],
});

/**
 * Таблица операций для runtime: файлы ответов, связь параметров с состоянием,
 * команды изменения состояния.
 *
 * @param {Array} operations — operations.json
 * @param {string[]} stateNames — имена переменных состояния
 * @returns {object}
 */
const buildTable = (operations, stateNames) => {
    const table = {};

    operations.forEach((operation) => {
        const responses = Object.fromEntries(operation.responses.map((response) => [response.code, response]));
        const success = operation.responses.find((response) => response.code >= 200 && response.code < 300);
        const boundParams = operation.pathParams.filter((name) => stateNames.includes(name));

        // Несовпадение связанного параметра → 404 (или 400), если такой ответ
        // описан в спецификации; иначе — пустой 404
        let paramErrorStatus;
        if (boundParams.length > 0) {
            paramErrorStatus = [404, 400].find((code) => responses[code]) ?? 404;
            responses[paramErrorStatus] ??= { code: paramErrorStatus, file: null, contentType: null };
        }

        table[operation.operationId] = {
            id: operation.operationId,
            defaultStatus: (success ?? operation.responses[0]).code,
            responses,
            boundParams,
            paramErrorStatus,
        };
    });

    return table;
};

/**
 * Служебный код handlers.js: чтение заголовка x-mock-status, пути в объектах,
 * подмена значений состояния, применение команд, загрузка и отправка ответов.
 *
 * @param {object} options
 * @param {boolean} options.sessionCookie
 * @param {number[]|undefined} options.raceCondition
 * @returns {string}
 */
const buildRuntime = ({ sessionCookie, raceCondition }) => {
    const sessionPart = sessionCookie
        ? `const sessions = new Map();

export const getSession = (request) => {
    const sessionId = request.headers.get("x-mock-session") || crypto.randomUUID();
    if (!sessions.has(sessionId)) {
        sessions.set(sessionId, { state: createState(), calls: {} });
    }
    const { state, calls } = sessions.get(sessionId);
    return { sessionId, state, calls };
};

const sessionHeaders = (sessionId) => ({ "x-mock-session": sessionId });

export const respond = (json, sessionId, status = 200) => HttpResponse.json(json, {
    status,
    headers: sessionHeaders(sessionId)
});
`
        : `export const state = createState();

const calls = {};

const getSession = () => ({ sessionId: null, state, calls });

const sessionHeaders = () => ({});

export const respond = (json, _sessionId, status = 200) => HttpResponse.json(json, { status });
`;

    const delayPart = raceCondition
        ? `
// Случайная задержка checkRaceCondition: [min, max] в секундах
const delay = () => new Promise((resolve) => setTimeout(resolve, Math.random() * (${raceCondition[1] * 1000} - ${raceCondition[0] * 1000}) + ${raceCondition[0] * 1000}));
`
        : "";

    return `${sessionPart}${delayPart}\nconst getForcedStatus = (request) => {
    const raw = request.headers.get("x-mock-status");
    return raw === null ? null : Number(raw);
};

const getPath = (obj, dotPath) => dotPath.split(".").reduce((node, key) => (node === null || node === undefined ? undefined : node[key]), obj);

const hasPath = (obj, dotPath) => {
    let current = obj;
    return dotPath.split(".").every((key) => {
        if (current === null || typeof current !== "object" || !(key in current)) {
            return false;
        }
        current = current[key];
        return true;
    });
};

const setPath = (obj, dotPath, value) => {
    const keys = dotPath.split(".");
    const last = keys.pop();
    const parent = keys.reduce((node, key) => {
        if (node[key] === null || typeof node[key] !== "object") {
            node[key] = {};
        }
        return node[key];
    }, obj);
    parent[last] = value;
};

const matches = (state, conditions) => Object.entries(conditions ?? {}).every(([key, value]) => getPath(state, key) === value);

// Подмена в теле ответа значений состояния (только существующие пути)
const applyState = (json, state) => {
    Object.entries(state).forEach(([key, value]) => {
        if (hasPath(json, key)) {
            setPath(json, key, value);
        }
    });
    return json;
};

// Команды операции: массив шагов, каждый вызов применяет следующий шаг,
// последний повторяется. Срабатывает только при выполнении условия \`when\`.
const applyCommands = (operation, state, calls) => {
    const commands = operation.commands;
    if (commands === undefined || !matches(state, operation.when)) {
        return;
    }
    const index = Math.min(calls[operation.id] ?? 0, commands.length - 1);
    calls[operation.id] = index + 1;
    Object.entries(commands[index]).forEach(([key, value]) => {
        setPath(state, key, value);
    });
};

const loadBody = async (response) => {
    if (response.file === null) {
        return null;
    }
    if (response.contentType.includes("json")) {
        return structuredClone((await import("./" + response.file, { with: { type: "json" } })).default);
    }
    return fs.readFileSync(new URL("./" + response.file, import.meta.url), "utf8");
};

const sendResponse = async (response, sessionId, state) => {
    const body = await loadBody(response);
    if (body === null) {
        return new HttpResponse(null, { status: response.code, headers: sessionHeaders(sessionId) });
    }
    if (typeof body === "object") {
        return respond(applyState(body, state), sessionId, response.code);
    }
    return new HttpResponse(body, {
        status: response.code,
        headers: { ...sessionHeaders(sessionId), "Content-Type": response.contentType }
    });
};

const respondOperation = async (id, { request, params }) => {
    const operation = operations[id];
    const { sessionId, state, calls } = getSession(request);
    const forcedStatus = getForcedStatus(request);

    if (forcedStatus !== null && !(forcedStatus in operation.responses)) {
        return new HttpResponse(\`В спецификации нет ответа \${forcedStatus} для операции \${id}\`, {
            status: 400,
            headers: { ...sessionHeaders(sessionId), "Content-Type": "text/plain; charset=utf-8" }
        });
    }

    // Параметры пути, связанные с состоянием по имени: {application_id} ↔ state.application_id
    const mismatched = operation.boundParams.find((name) => String(params[name]) !== String(getPath(state, name)));
    const code = mismatched === undefined ? (forcedStatus ?? operation.defaultStatus) : operation.paramErrorStatus;
${raceCondition ? "    await delay();\n" : ""}    if (code < 300) {
        applyCommands(operation, state, calls);
    }
    return sendResponse(operation.responses[code], sessionId, state);
};
`;
};

/**
 * Сборка полного текста handlers.js.
 *
 * @param {Array} operations — operations.json
 * @param {object} config — настройки из секции `openapi`
 * @returns {string}
 */
const buildHandlersSource = (operations, config) => {
    const stateEntries = Array.isArray(config.state) ? config.state : [];
    const stateNames = stateEntries.map((entry) => entry.name);
    const generated = stateEntries.filter((entry) => entry.generate === "uuid").map((entry) => entry.name);
    const raceCondition = Array.isArray(config.checkRaceCondition) && config.checkRaceCondition.length === 2
        ? config.checkRaceCondition
        : undefined;

    const table = buildTable(operations, stateNames);
    Object.entries(config.operations ?? {}).forEach(([id, settings]) => {
        if (table[id] === undefined) {
            process.stderr.write(`⚠ operations.${id}: такой операции нет в спецификации, настройка пропущена\n`);
            return;
        }
        Object.assign(table[id], normalizeCommands(settings));
    });

    const staticState = Object.fromEntries(stateEntries
        .filter((entry) => !generated.includes(entry.name))
        .map((entry) => [entry.name, getInitialValue(entry)]));

    const lines = [
        'import { http, HttpResponse } from "msw"',
        ...(operations.some((operation) => operation.responses.some((response) => response.file && !response.contentType?.includes("json")))
            ? ['import fs from "node:fs"']
            : []),
        "",
        `export const initialState = ${toObjectLiteral(staticState)};`,
        "",
    ];

    if (generated.length > 0) {
        lines.push("// Значения состояния, уникальные для каждой сессии");
        lines.push("const createGeneratedState = () => ({");
        lines.push(generated.map((name) => `    ${name}: crypto.randomUUID()`).join(",\n"));
        lines.push("});");
        lines.push("");
        lines.push("const createState = () => ({");
        lines.push("    ...initialState,");
        lines.push("    ...createGeneratedState()");
        lines.push("});");
    } else {
        lines.push("const createState = () => ({ ...initialState });");
    }

    lines.push("");
    lines.push(buildRuntime({ sessionCookie: Boolean(config.sessionCookie), raceCondition }).trimEnd());
    lines.push("");
    lines.push("// Таблица операций: файлы ответов, связь path-параметров с состоянием, команды");
    lines.push(`const operations = ${JSON.stringify(table, null, 4).replace(/"(\d+)":/g, "$1:")};`);
    lines.push("");
    lines.push("export const handlers = [");
    const handlerLines = operations.map((operation) => (
        `    http.${operation.method}("${toMswPath(operation.path)}", (options) => respondOperation("${operation.operationId}", options))`
    ));
    lines.push(handlerLines.join(",\n"));
    lines.push("]");
    lines.push("");

    return lines.join("\n");
};

/**
 * Основная функция скрипта.
 */
const main = async () => {
    const args = process.argv.slice(2);
    const [dirArg] = args;
    if (!dirArg) {
        return fail([
            "Ошибка: не указана папка мока",
            "",
            "Пример запуска:",
            "  node src/create-handlers-openapi.js ./mocks/bananza-openapi -conf ./msw-har.config.js -mock bananza-openapi",
            "",
        ].join("\n"));
    }

    const mocksDir = path.resolve(dirArg);
    const configPath = getFlag(args, "-conf");
    if (!configPath) {
        return fail("Ошибка: не указан файл конфигурации (-conf)");
    }
    if (!fs.existsSync(configPath)) {
        return fail(`Ошибка: файл конфигурации не найден: ${configPath}`);
    }

    const mockName = getFlag(args, "-mock") ?? baseName(mocksDir);
    const config = await loadOpenapiConfig(path.resolve(configPath), mockName);
    const operations = readJsonFile(path.join(mocksDir, "operations.json"));

    if (!Array.isArray(operations)) {
        return fail(`Ошибка: не удалось прочитать operations.json в ${mocksDir}. Сначала запустите unopenapi.js`);
    }

    const source = buildHandlersSource(operations, config);
    fs.writeFileSync(path.join(mocksDir, "handlers.js"), source, "utf8");

    process.stdout.write(`✓ Файл handlers.js создан: ${path.join(mocksDir, "handlers.js")}\n`);
    process.stdout.write(`  Обработчиков сгенерировано: ${operations.length}\n`);
};

main();
