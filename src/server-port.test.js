import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_PORT, resolvePort } from "./server-port.js";

describe("resolvePort", () => {
    it("возвращает порт, заданный числом", () => {
        assert.equal(resolvePort(3002), 3002);
        assert.equal(resolvePort(1), 1);
        assert.equal(resolvePort(65535), 65535);
    });

    it("возвращает порт, заданный числовой строкой (флаг -port)", () => {
        assert.equal(resolvePort("3002"), 3002);
        assert.equal(resolvePort(" 8080 "), 8080);
    });

    it("возвращает null для значения вне диапазона 1–65535", () => {
        [0, -1, 65536, "0", "70000"].forEach((value) => {
            assert.equal(resolvePort(value), null, `ожидался null для ${String(value)}`);
        });
    });

    it("возвращает null для нецелого числа", () => {
        [3002.5, "3002.5"].forEach((value) => {
            assert.equal(resolvePort(value), null, `ожидался null для ${String(value)}`);
        });
    });

    it("возвращает null для нечислового значения", () => {
        [undefined, null, "", "   ", "abc", NaN, Infinity, true, false, {}, []].forEach((value) => {
            assert.equal(resolvePort(value), null, `ожидался null для ${typeof value} ${String(value)}`);
        });
    });

    it("порт по умолчанию — корректное значение", () => {
        assert.equal(resolvePort(DEFAULT_PORT), DEFAULT_PORT);
    });
});
