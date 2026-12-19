import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFakers, createHash, followRef, generateExample, resolveRef } from "./openapi-schema.js";

const spec = {
    components: {
        schemas: {
            Uuid: { type: "string", format: "uuid" },
            PersonName: { type: "string", minLength: 2, maxLength: 255, pattern: "^(([а-яёА-ЯЁ]+\\s*-*'*[а-яёА-ЯЁ]+)|(\\s*[а-яёА-ЯЁ]{2,}\\s*))$" },
            Status: {
                type: "object",
                required: ["id", "status", "next_step"],
                properties: {
                    id: { $ref: "#/components/schemas/Uuid" },
                    status: { type: "string", enum: ["draft", "completed"] },
                    next_step: { type: ["string", "null"], enum: ["passport", "address"] },
                },
            },
            Created: {
                allOf: [
                    { $ref: "#/components/schemas/Status" },
                    {
                        type: "object",
                        required: ["token"],
                        properties: { token: { type: "string", examples: ["abc"] } },
                    },
                ],
            },
        },
    },
};

/**
 * Контекст генерации с фиксированным зерном.
 *
 * @param {object} extra
 * @returns {object}
 */
const createContext = (extra = {}) => ({
    ...createFakers(createHash("test")),
    spec,
    shared: new Map(),
    sharedSeed: 1,
    ...extra,
});

describe("resolveRef и followRef", () => {
    it("находит значение по локальной ссылке", () => {
        assert.deepEqual(resolveRef(spec, "#/components/schemas/Uuid"), { type: "string", format: "uuid" });
    });

    it("подставляет $ref, а соседние ключи перекрывают цель", () => {
        const node = followRef(spec, { $ref: "#/components/schemas/Uuid", description: "переопределено" });
        assert.deepEqual(node, { type: "string", format: "uuid", description: "переопределено" });
    });

    it("бросает ошибку на внешней ссылке, битой ссылке и цикле", () => {
        assert.throws(() => resolveRef(spec, "./other.yaml#/X"), /локальные ссылки/);
        assert.throws(() => resolveRef(spec, "#/components/schemas/Nope"), /не найдена/);
        const cyclic = { a: { $ref: "#/b" }, b: { $ref: "#/a" } };
        assert.throws(() => followRef(cyclic, cyclic.a), /Циклическая ссылка/);
    });
});

describe("приоритет источников значения", () => {
    it("const важнее example, enum и default: пример, противоречащий const, невалиден", () => {
        assert.equal(generateExample({ type: "string", example: "из example", const: "c", enum: ["e"], default: "d" }), "c");
        assert.equal(generateExample({ type: "string", examples: ["из examples"], enum: ["e"], default: "d" }), "из examples");
        assert.equal(generateExample({ type: "string", example: "из example", enum: ["e"], default: "d" }), "из example");
        assert.equal(generateExample({ type: "string", enum: ["первое", "второе"], default: "d" }), "первое");
        assert.equal(generateExample({ type: "integer", default: 7 }, createContext()), 7);
    });

    it("пример в стиле OpenAPI 3.0 (объект со значением) тоже читается", () => {
        assert.equal(generateExample({ type: "string", examples: { main: { value: "из main" } } }), "из main");
    });

    it("$ref разрешается и генерируется по целевой схеме", () => {
        const value = generateExample({ $ref: "#/components/schemas/PersonName" }, createContext({ propertyName: "name" }));
        assert.match(value, /^[А-ЯЁ][а-яё]+$/);
    });
});

describe("комбинаторы", () => {
    it("allOf объединяет свойства и required", () => {
        const value = generateExample({ $ref: "#/components/schemas/Created" }, createContext());
        assert.deepEqual(Object.keys(value).sort(), ["id", "next_step", "status", "token"]);
        assert.equal(value.token, "abc");
        assert.equal(value.status, "draft");
    });

    it("oneOf выбирает первую не-null ветку", () => {
        const nullable = { oneOf: [{ $ref: "#/components/schemas/PersonName" }, { type: "null" }] };
        assert.equal(typeof generateExample(nullable, createContext()), "string");
        const reversed = { anyOf: [{ type: "null" }, { type: "string", examples: ["значение"] }] };
        assert.equal(generateExample(reversed, createContext()), "значение");
    });

    it("тип массивом берёт первый не-null", () => {
        const value = generateExample({ type: ["string", "null"], maxLength: 10 }, createContext({ propertyName: "flat" }));
        assert.equal(typeof value, "string");
        assert.equal(generateExample({ type: ["null"] }, createContext()), null);
    });
});

describe("генерация по типу", () => {
    it("строка: format, имя свойства, pattern, затем общий вариант", () => {
        assert.match(generateExample({ type: "string", format: "email" }, createContext()), /^[\w.+-]+@[\w-]+\.[\w.]+$/);
        assert.match(generateExample({ type: "string", format: "date-time" }, createContext()), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        assert.equal(generateExample({ type: "string", format: "date" }, createContext()).length, 10);
        assert.match(generateExample({ type: "string", format: "uri" }, createContext()), /^https:\/\/[a-z0-9.-]+\.[a-z]+\/?$/);
        assert.match(generateExample({ type: "string", format: "uuid" }, createContext()), /^[\da-f-]{36}$/);
        assert.match(generateExample({ type: "string", format: "ipv4" }, createContext()), /^\d{1,3}(\.\d{1,3}){3}$/);

        assert.equal(typeof generateExample({ type: "string" }, createContext({ propertyName: "first_name" })), "string");
        assert.match(generateExample({ type: "string" }, createContext({ propertyName: "email" })), /@/);
        assert.match(generateExample({ type: "string" }, createContext({ propertyName: "city" })), /^[А-ЯЁ][а-яё]+$/);

        assert.match(generateExample({ type: "string", pattern: "^\\d{4}$" }, createContext()), /^\d{4}$/);
        assert.ok(generateExample({ type: "string", minLength: 3, maxLength: 5 }, createContext()).length >= 3);
        assert.ok(generateExample({ type: "string", minLength: 3, maxLength: 5 }, createContext()).length <= 5);
        assert.equal(generateExample({ type: "string", maxLength: 0 }, createContext()), "");
    });

    it("кириллическое имя проходит в кириллический pattern, латиница — нет", () => {
        const schema = { type: "string", pattern: "^[а-яА-ЯЁё]+$" };
        assert.match(generateExample(schema, createContext({ propertyName: "last_name" })), /^[а-яА-ЯЁё]+$/);
        const email = generateExample({ type: "string", pattern: "^[а-яА-ЯЁё]+$" }, createContext({ propertyName: "email" }));
        assert.match(email, /^[а-яА-ЯЁё]+$/, "email не прошёл паттерн — сработал следующий источник");
    });

    it("число: границы из схемы, кратность, целость", () => {
        const values = Array.from({ length: 20 }, () => generateExample({ type: "integer", minimum: 1000, maximum: 50000 }, createContext()));
        values.forEach((value) => {
            assert.ok(Number.isInteger(value) && value >= 1000 && value <= 50000, `${value} вне границ`);
        });
        assert.equal(generateExample({ type: "integer", minimum: 5, maximum: 5 }, createContext()), 5);
        assert.equal(generateExample({ type: "integer", exclusiveMinimum: 4, exclusiveMaximum: 6 }, createContext()), 5);
        assert.equal(generateExample({ type: "number", multipleOf: 10, minimum: 10, maximum: 100 } , createContext()) % 10, 0);
        assert.equal(typeof generateExample({ type: "number" }, createContext()), "number");
        const bounded = generateExample({ type: "integer" }, createContext({ propertyName: "poll_after_seconds" }));
        assert.ok(bounded >= 1 && bounded <= 60, "имя с _seconds даёт разумный диапазон");
    });

    it("булево значение по умолчанию false, null — null", () => {
        assert.equal(generateExample({ type: "boolean" }, createContext()), false);
        assert.equal(generateExample({ type: "boolean", default: true }, createContext()), true);
        assert.equal(generateExample({ type: "null" }, createContext()), null);
    });

    it("объект: свойства, additionalProperties, пустая схема", () => {
        const object = generateExample({ type: "object", properties: { a: { type: "string", examples: ["x"] }, b: { type: "integer", examples: [1] } } }, createContext());
        assert.deepEqual(object, { a: "x", b: 1 });
        assert.deepEqual(generateExample({ type: "object", additionalProperties: { type: "string", examples: ["v"] } }, createContext({ propertyName: "errors" })), { error: "v" });
        assert.deepEqual(generateExample({ type: "object", additionalProperties: true }, createContext()), {});
        assert.deepEqual(generateExample({}, createContext()), {});
        assert.deepEqual(generateExample(true, createContext()), {});
        assert.equal(generateExample(false, createContext()), null);
    });

    it("массив: minItems/maxItems, по умолчанию один элемент", () => {
        assert.deepEqual(generateExample({ type: "array", items: { type: "integer", examples: [5] } }, createContext()), [5]);
        assert.deepEqual(generateExample({ type: "array", maxItems: 0, items: { type: "string" } }, createContext()), []);
        const many = generateExample({ type: "array", minItems: 3, maxItems: 3, items: { type: "integer", examples: [1] } }, createContext());
        assert.equal(many.length, 3);
    });

    it("рекурсивная схема не зацикливается", () => {
        const recursive = { type: "object", properties: { child: { $ref: "#/components/schemas/Node" } } };
        const local = { components: { schemas: { Node: recursive } } };
        const value = generateExample(recursive, createContext({ spec: local }));
        assert.equal(typeof value, "object");
    });
});

describe("детерминированность и общие значения", () => {
    it("одно зерно даёт одинаковый пример", () => {
        const schema = { type: "object", properties: { a: { type: "string" }, b: { type: "integer", minimum: 1, maximum: 1000 } } };
        assert.deepEqual(generateExample(schema, createContext()), generateExample(schema, createContext()));
    });

    it("uuid с одним именем общий для разных операций", () => {
        const first = generateExample({ type: "string", format: "uuid" }, createContext({ propertyName: "application_id", faker: createFakers(1).faker }));
        const second = generateExample({ type: "string", format: "uuid" }, createContext({ propertyName: "application_id", faker: createFakers(999).faker }));
        const other = generateExample({ type: "string", format: "uuid" }, createContext({ propertyName: "visit_id" }));
        assert.equal(first, second);
        assert.notEqual(first, other);
    });
});
