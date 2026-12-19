import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { baseName, fail, getFlag, readJsonFile, removeDirectory, writeJsonFile, writeTextFile } from "./openapi-config.js";
import { createFakers, createHash, followRef, generateExample } from "./openapi-schema.js";

/**
 * Спецификация OpenAPI → json-файлы мока.
 *
 * Для каждой операции (одна папка = operationId):
 *   request.json           — пример тела запроса
 *   response-<код>.json    — пример тела ответа для каждого кода в спецификации
 *                            (для не-json типов — response-<код>.txt)
 * плюс operations.json — манифест: порядок операций, файлы, path-параметры.
 *
 * Запуск:
 *   node src/unopenapi.js ./source/bananza-openapi.yaml -mocks-dir ./mocks/bananza-openapi
 */

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/**
 * Чтение и разбор спецификации (yaml или json).
 *
 * @param {string} specPath
 * @returns {object}
 */
const parseSpec = (specPath) => {
    const raw = fs.readFileSync(specPath, "utf8");
    try {
        return specPath.endsWith(".json") ? JSON.parse(raw) : YAML.parse(raw);
    } catch (error) {
        return fail(`Ошибка: не удалось разобрать файл спецификации: ${specPath}\n${error.message}`);
    }
};

/**
 * Порядок кодов ответов так, как они идут в файле.
 *
 * Ключи ответов — числа, а JS перебирает целочисленные ключи объекта
 * по возрастанию: `201` из файла всегда оказывается после `200`, и порядок
 * теряется. Поэтому порядок читается отдельно из YAML-документа.
 * Для json-спецификации вернётся пустая Map (порядок объекта).
 *
 * @param {string} specPath
 * @returns {Map<string, string[]>} — ключ `"<method> <path>"` → коды по порядку
 */
const readResponseOrder = (specPath) => {
    if (specPath.endsWith(".json")) {
        return new Map();
    }
    const document = YAML.parseDocument(fs.readFileSync(specPath, "utf8"));
    const order = new Map();
    const paths = document.getIn(["paths"]);
    if (!YAML.isMap(paths)) {
        return order;
    }
    paths.items.forEach((pathItem) => {
        const routePath = pathItem.key.value;
        HTTP_METHODS.forEach((method) => {
            const responses = document.getIn(["paths", routePath, method, "responses"]);
            if (YAML.isMap(responses)) {
                order.set(`${method} ${routePath}`, responses.items.map((item) => String(item.key.value)));
            }
        });
    });
    return order;
};

/**
 * Имена параметров пути: из шаблона `/a/{id}` и из `parameters` с `in: path`.
 *
 * @param {object} spec
 * @param {string} routePath
 * @param {...object} nodes — path item и операция
 * @returns {string[]}
 */
const collectPathParams = (spec, routePath, ...nodes) => {
    const fromTemplate = [...routePath.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
    const fromParameters = nodes.flatMap((node) => (node?.parameters ?? [])
        .map((parameter) => followRef(spec, parameter))
        .filter((parameter) => parameter.in === "path")
        .map((parameter) => parameter.name));
    return [...new Set([...fromTemplate, ...fromParameters])];
};

/**
 * Пример тела на уровне media type: `example` или `examples`.
 *
 * @param {object} mediaObject
 * @returns {{ok: boolean, value: *}}
 */
const getMediaExample = (mediaObject) => {
    if (mediaObject.example !== undefined) {
        return { ok: true, value: mediaObject.example };
    }
    if (Array.isArray(mediaObject.examples) && mediaObject.examples.length > 0) {
        return { ok: true, value: mediaObject.examples[0] };
    }
    const first = Object.values(mediaObject.examples ?? {})[0];
    if (first !== undefined) {
        return { ok: true, value: first && typeof first === "object" && "value" in first ? first.value : first };
    }
    return { ok: false };
};

/**
 * Запись тела в файл. Тип файла — по media type: json → `.json`, иначе `.txt`.
 *
 * @param {string} mocksDir — корень папки мока
 * @param {string} dirName — папка операции
 * @param {string} name — имя файла без расширения
 * @param {string} contentType
 * @param {*} body
 * @returns {string} — путь к файлу относительно mocksDir
 */
const writeBody = (mocksDir, dirName, name, contentType, body) => {
    const isJson = contentType.includes("json");
    const extension = isJson ? "json" : "txt";
    const fileName = `${name}.${extension}`;
    const filePath = path.join(mocksDir, dirName, fileName);
    if (isJson) {
        writeJsonFile(filePath, body);
    } else {
        writeTextFile(filePath, typeof body === "string" ? body : JSON.stringify(body));
    }
    return `${dirName}/${fileName}`;
};

/**
 * Имя папки операции: operationId, без него — слаг из метода и пути.
 *
 * @param {object} operation
 * @param {string} method
 * @param {string} routePath
 * @returns {string}
 */
const toDirName = (operation, method, routePath) => {
    const source = operation.operationId || `${method}${routePath}`;
    return source
        .replace(/[{}]/g, "")
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "");
};

/**
 * Примеры ответов операции: по одному файлу на код из спецификации.
 *
 * @param {object} spec
 * @param {object} operation
 * @param {object} options
 * @param {string} options.mocksDir
 * @param {string} options.dirName
 * @param {string} options.mockName
 * @param {Map<string, string>} options.shared
 * @param {string[]} options.responseOrder
 * @param {number} options.sharedSeed
 * @returns {Array<{code: number, file: string|null, contentType: string|null}>}
 */
const extractResponses = (spec, operation, options) => {
    const { mocksDir, dirName, mockName, shared, responseOrder, sharedSeed } = options;
    const responses = followRef(spec, operation.responses) ?? {};
    const isOnlyDefault = Object.keys(responses).length === 1;

    const entries = Object.entries(responses)
        .map(([key, rawResponse]) => ({ key, rawResponse, order: responseOrder.indexOf(key) }))
        .sort((a, b) => a.order - b.order);

    return entries.flatMap(({ key, rawResponse }) => {
        const isDefault = key === "default";
        const code = isDefault ? (isOnlyDefault ? 200 : 500) : Number(key);
        if (!isDefault && !Number.isInteger(code)) {
            process.stderr.write(`⚠ Пропущен ответ "${key}" операции ${dirName}: код должен быть числом\n`);
            return [];
        }

        const response = followRef(spec, rawResponse) ?? {};
        const mediaEntry = Object.entries(response.content ?? {})[0];
        if (mediaEntry === undefined) {
            return [{ code, file: null, contentType: null }];
        }

        const [contentType, mediaObject] = mediaEntry;
        const mediaExample = getMediaExample(mediaObject);
        const body = mediaExample.ok
            ? mediaExample.value
            : generateExample(mediaObject.schema, {
                ...createFakers(createHash(`${mockName}:${dirName}:${code}`)),
                spec,
                shared,
                sharedSeed,
            });
        const file = writeBody(mocksDir, dirName, `response-${code}`, contentType, body);
        return [{ code, file, contentType }];
    });
};

/**
 * Пример тела запроса: первый media type из requestBody.
 *
 * @param {object} spec
 * @param {object} operation
 * @param {object} options
 * @returns {{file: string, contentType: string}|null}
 */
const extractRequest = (spec, operation, options) => {
    const { mocksDir, dirName, mockName, shared, sharedSeed } = options;
    const requestBody = operation.requestBody === undefined ? {} : followRef(spec, operation.requestBody);
    const mediaEntry = Object.entries(requestBody.content ?? {})[0];
    if (mediaEntry === undefined) {
        return null;
    }

    const [contentType, mediaObject] = mediaEntry;
    const mediaExample = getMediaExample(mediaObject);
    const body = mediaExample.ok
        ? mediaExample.value
        : generateExample(mediaObject.schema, {
            ...createFakers(createHash(`${mockName}:${dirName}:request`)),
            spec,
            shared,
            sharedSeed,
        });
    // json — тело как есть; form (urlencoded, multipart) и прочие — тоже json-файл с примером полей
    const name = contentType.includes("json") ? "request" : "request-form";
    const file = writeBody(mocksDir, dirName, name, "application/json", body);
    return { file, contentType };
};

/**
 * Удаление папок операций, которых больше нет в спецификации.
 *
 * @param {string} mocksDir
 * @param {string[]} actualDirs
 */
const removeStaleDirs = (mocksDir, actualDirs) => {
    const previous = readJsonFile(path.join(mocksDir, "operations.json"));
    if (!Array.isArray(previous)) {
        return;
    }
    previous
        .map((operation) => operation.dir)
        .filter((dir) => dir && !actualDirs.includes(dir))
        .forEach((dir) => {
            removeDirectory(path.join(mocksDir, dir));
            process.stdout.write(`Удалена папка операции, которой нет в спецификации: ${dir}\n`);
        });
};

/**
 * Основная функция скрипта.
 */
const main = () => {
    const args = process.argv.slice(2);
    const [specArg] = args;
    if (!specArg) {
        return fail([
            "Ошибка: не указан файл спецификации OpenAPI",
            "",
            "Пример запуска:",
            "  node src/unopenapi.js ./source/bananza-openapi.yaml -mocks-dir ./mocks/bananza-openapi",
            "",
        ].join("\n"));
    }

    const specPath = path.resolve(specArg);
    if (!fs.existsSync(specPath)) {
        return fail(`Ошибка: файл спецификации не найден: ${specPath}`);
    }

    const mockName = baseName(specPath);
    const mocksDir = path.resolve(getFlag(args, "-mocks-dir") ?? path.join("mocks", mockName));
    const spec = parseSpec(specPath);
    const responseOrderByOperation = readResponseOrder(specPath);

    if (typeof spec.openapi !== "string" || !spec.openapi.startsWith("3.") || typeof spec.paths !== "object" || spec.paths === null) {
        return fail(`Ошибка: файл не похож на OpenAPI 3.x (нет openapi/paths): ${specPath}`);
    }

    const shared = new Map();
    const sharedSeed = createHash(`${mockName}:shared`);
    const operations = [];
    const usedDirs = new Set();

    Object.entries(spec.paths).forEach(([routePath, rawPathItem]) => {
        const pathItem = followRef(spec, rawPathItem) ?? {};
        HTTP_METHODS.forEach((method) => {
            const operation = pathItem[method];
            if (operation === undefined || typeof operation !== "object") {
                return;
            }

            let dirName = toDirName(operation, method, routePath);
            const baseDir = dirName;
            let suffix = 2;
            while (usedDirs.has(dirName)) {
                dirName = `${baseDir}-${suffix}`;
                suffix += 1;
            }
            usedDirs.add(dirName);

            const options = {
                mocksDir,
                dirName,
                mockName,
                shared,
                sharedSeed,
                responseOrder: responseOrderByOperation.get(`${method} ${routePath}`) ?? [],
            };
            const pathParams = collectPathParams(spec, routePath, pathItem, operation);
            const responses = extractResponses(spec, operation, options);
            const request = extractRequest(spec, operation, options);
            const success = responses.find((response) => response.code >= 200 && response.code < 300) ?? responses[0];

            operations.push({
                order: operations.length + 1,
                dir: dirName,
                operationId: dirName,
                summary: operation.summary ?? null,
                method,
                path: routePath,
                pathParams,
                request,
                defaultStatus: success?.code ?? 200,
                responses,
            });
        });
    });

    if (operations.length === 0) {
        return fail(`Ошибка: в спецификации нет операций: ${specPath}`);
    }

    removeStaleDirs(mocksDir, operations.map((operation) => operation.dir));
    writeJsonFile(path.join(mocksDir, "operations.json"), operations);

    const files = operations.reduce((sum, operation) => (
        sum + (operation.request ? 1 : 0) + operation.responses.filter((response) => response.file).length
    ), 0);

    const methodLabel = { get: "GET", put: "PUT", post: "POST", delete: "DELETE", patch: "PATCH", head: "HEAD", options: "OPTIONS", trace: "TRACE" };
    process.stdout.write("Операции:\n");
    operations.forEach((operation) => {
        const codes = operation.responses.map((response) => response.code).join(", ");
        process.stdout.write(`  ${methodLabel[operation.method].padEnd(7)} ${operation.path}  →  ${operation.dir}  [${codes}]\n`);
    });
    process.stdout.write(`\nГотово. Операций: ${operations.length}, файлов: ${files}\n`);
    process.stdout.write(`Моки сохранены в: ${mocksDir}\n`);
};

main();
