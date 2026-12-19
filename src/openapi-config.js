import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Общие помощники скриптов генерации мока из OpenAPI-спецификации
 * (unopenapi.js и create-handlers-openapi.js).
 */

/**
 * Прерывание с сообщением об ошибке.
 *
 * @param {string} message
 */
export const fail = (message) => {
    process.stderr.write(`${message}\n`);
    process.exit(1);
};

/**
 * Значение флага командной строки (`-conf value`).
 *
 * @param {string[]} args — аргументы без имени скрипта
 * @param {string} name — имя флага, например "-conf"
 * @returns {string|undefined}
 */
export const getFlag = (args, name) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
};

/**
 * Настройки генерации для мока из секции `openapi` конфига.
 *
 * `openapi.default` применяется ко всем спецификациям, секция с именем мока
 * (имя файла без расширения) перекрывает её по верхнеуровневым ключам.
 *
 * @param {string} configPath — абсолютный путь к msw-har.config.js
 * @param {string} mockName — имя мока
 * @returns {Promise<object>}
 */
export const loadOpenapiConfig = async (configPath, mockName) => {
    const module = await import(pathToFileURL(configPath).href);
    const section = module.default?.openapi ?? {};
    return { ...(section.default ?? {}), ...(section[mockName] ?? {}) };
};

/**
 * Чтение JSON-файла.
 *
 * @param {string} filePath
 * @returns {*|null}
 */
export const readJsonFile = (filePath) => {
    try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
        return null;
    }
};

/**
 * Запись JSON-файла с отступами (создаёт папку).
 *
 * @param {string} filePath
 * @param {*} data
 */
export const writeJsonFile = (filePath, data) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 4) + "\n", "utf8");
};

/**
 * Запись текстового файла (создаёт папку).
 *
 * @param {string} filePath
 * @param {string} text
 */
export const writeTextFile = (filePath, text) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, text, "utf8");
};

/**
 * Рекурсивное удаление папки, если она существует.
 *
 * @param {string} dirPath
 */
export const removeDirectory = (dirPath) => {
    fs.rmSync(dirPath, { recursive: true, force: true });
};

/**
 * Имя файла без расширения.
 *
 * @param {string} filePath
 * @returns {string}
 */
export const baseName = (filePath) => path.basename(filePath).replace(/\.[^.]+$/, "");
