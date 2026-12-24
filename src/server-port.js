/**
 * Порт mock-сервера (src/server-all.js) по умолчанию.
 * Используется, когда поле `port` в конфиге не задано и флаг `-port` не передан.
 */
export const DEFAULT_PORT = 3002;

/**
 * Нормализация значения порта из поля `port` конфига или флага `-port`.
 *
 * Число или числовая строка в диапазоне 1–65535 → номер порта.
 * Всё остальное (отсутствующее значение, нечисловая строка, дробное число,
 * выход за диапазон, булево значение, объект) → null: вызывающий код
 * сообщает об ошибке и завершает работу.
 *
 * @param {*} value — значение поля `port` конфига или аргумент флага `-port`
 * @returns {number|null}
 */
export const resolvePort = (value) => {
    if (typeof value !== "number" && typeof value !== "string") {
        return null;
    }

    const port = Number(value);

    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
};
