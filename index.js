#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { normalizeMockDirs } from "./src/mock-dirs.js";
import { DEFAULT_PORT, resolvePort } from "./src/server-port.js";

const ROOT = process.cwd();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "src");
const CONFIG_PATH = path.resolve(ROOT, "msw-har.config.js");

/**
 * Проверка существования файла.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
const fileExists = (filePath) => {
    try {
        return fs.existsSync(filePath);
    } catch {
        return false;
    }
};

/**
 * Загрузка единого конфиг-файла msw-har.config.js (ES-модуль с default export).
 *
 * @returns {Promise<object>}
 */
const loadConfig = async () => {
    if (!fileExists(CONFIG_PATH)) {
        console.error(`Ошибка: конфиг-файл не найден: ${CONFIG_PATH}`);
        process.exit(1);
    }

    // Подавляем MODULE_TYPELESS_PACKAGE_JSON warning: конфиг-файл .js
    // использует ES-синтаксис, но корневой package.json не имеет "type": "module"
    process.removeAllListeners("warning");

    const configUrl = pathToFileURL(CONFIG_PATH).href;
    const module = await import(configUrl);
    return module.default;
};

/**
 * Вид источника по расширению файла: "har" — записанный трафик,
 * "openapi" — спецификация OpenAPI (yaml или json).
 *
 * @param {string} fileName
 * @returns {string|null}
 */
const detectSourceKind = (fileName) => ({
    ".har": "har",
    ".yaml": "openapi",
    ".yml": "openapi",
    ".json": "openapi",
}[path.extname(fileName).toLowerCase()] ?? null);

/**
 * Определение имени типа по имени HAR-файла.
 *
 * Префикс имени (до "_") используется как ключ в секции `type` конфига.
 * Если такого ключа нет — используется `type.default`.
 *
 * @param {string} harName — имя HAR-файла
 * @param {object} typeSection — объект секции `type` из конфига
 * @returns {string|null} — имя типа или null (будет использован default)
 */
const detectTypeName = (harName, typeSection) => {
    const prefix = harName.split("_")[0];

    if (typeSection && typeSection[prefix]) {
        return prefix;
    }

    return null;
};

const config = await loadConfig();
const HAR_DIR = config.harDir || path.resolve(ROOT, "source");
const PORT = resolvePort(config.port ?? DEFAULT_PORT);

if (PORT === null) {
    console.error(`Ошибка: поле port в ${CONFIG_PATH} должно быть целым числом от 1 до 65535, получено: ${JSON.stringify(config.port)}`);
    process.exit(1);
}

// mockDir может быть строкой или массивом. Генерация моков идёт в первую
// папку, сервер (server-all.js) читает моки из всех папок.
const MOCK_DIRS = normalizeMockDirs(config.mockDir, ROOT);
const MOCKS_DIR = MOCK_DIRS[0];
const SOURCE_DIR = HAR_DIR;

/**
 * Запуск команды node с наследованием stdio.
 * При ненулевом коде выхода — прерываем пайплайн.
 *
 * @param {string[]} cmd — массив аргументов (без `node`)
 */
const runNode = (cmd) => {
    console.log(`\n$ node ${cmd.join(" ")}\n`);

    const result = spawnSync("node", ["--no-warnings", ...cmd], {
        stdio: "inherit",
        cwd: ROOT,
    });

    if (result.status !== 0) {
        console.error(`\nКоманда завершилась с кодом ${result.status}`);
        process.exit(result.status ?? 1);
    }
};

/**
 * Запуск единого сервера со всеми моками из всех папок mockDir.
 * Порт берётся из поля `port` конфига (по умолчанию 3002).
 */
const runServer = () => {
    runNode([path.join(SRC_DIR, "server-all.js"), "-port", String(PORT), ...MOCK_DIRS]);
};

/**
 * Режим 1: передан путь до .har файла.
 * Разбиваем имя по "_" → префикс → ищем секцию type.<prefix> в конфиге.
 * Если секция не найдена — используется type.default.
 * Последовательно запускаем unhar-rpc, reduplicates, create-handlers-msw
 * и server.
 *
 * @param {string} harArg — аргумент командной строки (путь или имя)
 */
const runFromHar = (harArg) => {
    const harPath = path.resolve(ROOT, harArg);

    if (!fileExists(harPath)) {
        console.error(`Ошибка: HAR-файл не найден: ${harPath}`);
        process.exit(1);
    }

    const harName = path.basename(harPath);
    const typeName = detectTypeName(harName, config.type);
    const mocksName = path.basename(harName, ".har");
    const mocksDir = path.resolve(MOCKS_DIR, mocksName);

    const confArgs = ["-conf", CONFIG_PATH, "-mocks-dir", mocksDir];
    if (typeName) {
        confArgs.push("-type", typeName);
    }

    runNode([path.join(SRC_DIR, "unhar-rpc.js"), harPath, ...confArgs]);
    runNode([path.join(SRC_DIR, "reduplicates.js"), mocksDir, ...confArgs]);
    runNode([path.join(SRC_DIR, "create-handlers-msw.js"), mocksDir, ...confArgs]);
    runServer();
};

/**
 * Режим 2: передан путь до файла OpenAPI-спецификации (.yaml, .yml, .json).
 * Имя мока — имя файла без расширения; настройки берутся из секции `openapi`
 * конфига. Последовательно запускаем unopenapi, create-handlers-openapi и server.
 *
 * @param {string} specArg — аргумент командной строки (путь или имя)
 */
const runFromOpenapi = (specArg) => {
    const specPath = path.resolve(ROOT, specArg);

    if (!fileExists(specPath)) {
        console.error(`Ошибка: файл спецификации не найден: ${specPath}`);
        process.exit(1);
    }

    const mocksName = path.basename(specPath).replace(/\.[^.]+$/, "");
    const mocksDir = path.resolve(MOCKS_DIR, mocksName);

    runNode([path.join(SRC_DIR, "unopenapi.js"), specPath, "-mocks-dir", mocksDir]);
    runNode([path.join(SRC_DIR, "create-handlers-openapi.js"), mocksDir, "-conf", CONFIG_PATH, "-mock", mocksName]);
    runServer();
};

/**
 * Запуск пайплайна генерации по виду источника (расширению файла).
 *
 * @param {string} sourceArg — путь до HAR-файла или OpenAPI-спецификации
 */
const runFromSource = (sourceArg) => {
    const kind = detectSourceKind(sourceArg);

    if (kind === "openapi") {
        runFromOpenapi(sourceArg);
    } else if (kind === "har") {
        runFromHar(sourceArg);
    } else {
        console.error(`Ошибка: неподдерживаемое расширение файла: ${sourceArg}`);
        console.error("Ожидается .har (записанный трафик) или .yaml/.yml/.json (OpenAPI-спецификация).\n");
        printHelp();
        process.exit(1);
    }
};

/**
 * Режим -gen: показать файлы источников из harDir (HAR и OpenAPI).
 * После выбора файла — запустить полный пайплайн генерации.
 */
const runGen = async () => {
    if (!fs.existsSync(SOURCE_DIR)) {
        console.error(`Ошибка: папка с исходниками не найдена: ${SOURCE_DIR}`);
        process.exit(1);
    }

    const sourceFiles = fs
        .readdirSync(SOURCE_DIR, { withFileTypes: true })
        .filter((entry) => entry.isFile() && detectSourceKind(entry.name) !== null)
        .map((entry) => entry.name);

    if (sourceFiles.length === 0) {
        console.error(`Нет HAR-файлов и OpenAPI-спецификаций в ${HAR_DIR}.`);
        process.exit(1);
    }

    console.log("Файлы источников:\n");
    sourceFiles.forEach((file, index) => {
        const kind = detectSourceKind(file) === "openapi" ? "openapi" : "har";
        console.log(`  ${index + 1}. ${file}  (${kind})`);
    });

    const rl = createInterface({
        input: process.stdin,
        output: process.stdout,
    });

    const answer = await rl.question("\nВыберите номер файла: ");
    rl.close();

    const choice = Number.parseInt(answer, 10);

    if (Number.isNaN(choice) || choice < 1 || choice > sourceFiles.length) {
        console.error("Ошибка: неверный номер.");
        process.exit(1);
    }

    const selected = sourceFiles[choice - 1];
    const sourcePath = path.resolve(SOURCE_DIR, selected);

    runFromSource(sourcePath);
};

/**
 * Режим 3: аргументов нет.
 * Запускаем единый сервер, который поднимает ВСЕ папки моков из ./mocks
 * одновременно — каждая под своим префиксом (/<folder>/rpc/v1 и т.д.).
 * См. src/server-all.js.
 */
const runAll = () => {
    runServer();
};

/**
 * Справка по использованию index.js.
 */
const printHelp = () => {
    const usage = [
        "Использование: node index.js [опция] [аргумент]",
        "",
        "Опции:",
        "  -h, --help   показать эту справку и выйти",
        "  -gen         интерактивный выбор файла из harDir (msw-har.config.js)",
        "               и запуск полного пайплайна генерации:",
        "               HAR   — unhar-rpc → reduplicates → create-handlers-msw → server-all",
        "               OpenAPI — unopenapi → create-handlers-openapi → server-all",
        "",
        "Аргументы:",
        "  <файл.har>   путь до HAR-файла. Префикс имени (до \"_\") определяет тип",
        "               в секции `type` конфига msw-har.config.js.",
        "               Если тип не найден — используется type.default.",
        "               Запускается полный пайплайн генерации, затем поднимается server-all.",
        "",
        "  <файл.yaml|yml|json>",
        "               путь до OpenAPI-спецификации. Имя мока — имя файла без",
        "               расширения, настройки — секция `openapi` конфига.",
        "               Запускается пайплайн генерации, затем поднимается server-all.",
        "",
        "Без аргументов:",
        "  Запускает единый сервер со ВСЕМИ моками из всех папок mockDir одновременно.",
        "  Каждая папка доступна под префиксом /<имя-папки>/, например:",
        `    http://localhost:${PORT}/jrpc_newbie-ea_golden-case/rpc/v1`,
        "",
        "Конфигурация:",
        "  Читается из msw-har.config.js (в корне проекта).",
        "  harDir  — папка с исходниками (по умолчанию ./source).",
        "  mockDir — папка(и) для сгенерированных моков (по умолчанию ./mocks).",
        "            Можно указать массив папок: при генерации используется первая",
        "            папка, а сервер читает сгенерированные моки из всех.",
        "  port    — порт mock-сервера (по умолчанию 3002).",
        "  type    — секция с конфигами по имени типа (для HAR).",
        "            type.default используется, если тип не найден по префиксу.",
        "  openapi — секция с настройками моков из OpenAPI-спецификаций.",
        "            Подсекция с именем мока перекрывает openapi.default.",
        "",
        "Примеры:",
        "  node index.js -h",
        "  node index.js -gen",
        "  node index.js source/jrpc_newbie-ea.har",
        "  node index.js source/bananza-openapi.yaml",
        "  node index.js",
    ].join("\n");

    console.log(usage);
};

// pnpm может прокидывать `--` как literal аргумент — фильтруем его
const args = process.argv.slice(2).filter((a) => a !== "--");
const arg = args[0];

if (arg === "-h" || arg === "--help") {
    printHelp();
    process.exit(0);
} else if (arg === "-gen") {
    await runGen();
} else if (arg === undefined) {
    runAll();
} else if (detectSourceKind(arg) !== null) {
    runFromSource(arg);
} else {
    console.error(`Ошибка: неподдерживаемое расширение файла: ${arg}\n`);
    printHelp();
    process.exit(1);
}