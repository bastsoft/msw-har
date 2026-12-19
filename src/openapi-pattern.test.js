import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Faker, en } from "@faker-js/faker";
import { generateFromPattern } from "./openapi-pattern.js";

const createFaker = (seed) => new Faker({ locale: [en], seed });

/**
 * Генерирует `count` значений и проверяет каждое против pattern.
 *
 * @param {string} pattern
 * @param {number} count
 * @returns {string[]}
 */
const generateValid = (pattern, count = 15) => {
    const faker = createFaker(42);
    const regExp = new RegExp(pattern);
    return Array.from({ length: count }, () => {
        const value = generateFromPattern(pattern, faker);
        assert.notEqual(value, null, `не сгенерировалось значение для ${pattern}`);
        assert.ok(regExp.test(value), `значение "${value}" не проходит pattern ${pattern}`);
        return value;
    });
};

describe("генерация строки по pattern", () => {
    it("раскрывает \\d и экранированные символы", () => {
        const values = generateValid("^\\+79\\d{9}$");
        values.forEach((value) => assert.ok(value.startsWith("+79")));
        assert.equal(values[0].length, 12);
    });

    it("поддерживает точные квантификаторы {n} и {m,n}", () => {
        generateValid("^\\d{4}$").forEach((value) => assert.equal(value.length, 4));
        generateValid("^\\d{13,18}$").forEach((value) => assert.ok(value.length >= 13 && value.length <= 18));
    });

    it("поддерживает литералы вокруг групп с чередованием", () => {
        generateValid("^\\d{3}-\\d{3}$").forEach((value) => assert.match(value, /^\d{3}-\d{3}$/));
        generateValid("^(0[1-9]|1[0-2]) / \\d{2}$").forEach((value) => assert.match(value, /^(0[1-9]|1[0-2]) \/ \d{2}$/));
    });

    it("поддерживает символьные классы с кириллицей и диапазонами", () => {
        generateValid("^[а-яА-ЯЁё0-9\\- .,\\/]+$");
        generateValid("^[a-zA-Z\\- ]{3,}$").forEach((value) => assert.ok(value.length >= 3));
    });

    it("поддерживает классы с сокращениями \\s \\d и экранированием скобок", () => {
        generateValid("^[\\sа-яёА-ЯЁNn№\\d\\.\\-\\/\\(),]+$");
        generateValid("^[\\w.-]+@[\\w-]+\\.[\\w.]+$");
    });

    it("поддерживает вложенные группы, необязательные части и чередование", () => {
        // паттерн PersonName из source/bananza-openapi.yaml
        generateValid("^(([а-яёА-ЯЁ]+\\s*-*'*[а-яёА-ЯЁ]+)|(\\s*[а-яёА-ЯЁ]{2,}\\s*))$");
        generateValid("^\\+7 \\(\\d{3}\\) \\d{3}-\\d{2}-\\d{2}$");
        generateValid("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2}(\\.\\d+)?)?$");
    });

    it("поддерживает якоря, точку и ленивые квантификаторы", () => {
        generateValid("^[A-Z]{2}$");
        generateValid("^.{1,10}$");
        generateValid("^ab.*?c$");
        generateValid("^[^a-z]+$");
        generateValid("^[^\\d]+$");
    });

    it("поддерживает именованные группы и заглядывания (пропускает утверждение)", () => {
        generateValid("^(?<year>\\d{4})-\\d{2}$");
        generateValid("^(?=.*[A-Z])[A-Za-z\\d]{8,}$");
        generateValid("^(?!\\d+$)[A-Za-z\\d]+$");
    });

    it("игнорирует регистронезависимый флаг буквы в классе", () => {
        generateValid("^[A-Za-z]+$");
        generateValid("^[\\u0410-\\u042f]+$");
        generateValid("^[a-zа-я]+$", 30);
    });

    it("возвращает null для неподдерживаемого синтаксиса", () => {
        const faker = createFaker(1);
        assert.equal(generateFromPattern("^(a)\\1$", faker), null, "ссылка на группу");
        assert.equal(generateFromPattern("^(?i)abc$", faker), null, "инлайн-флаг");
        assert.equal(generateFromPattern("^\\p{L}+$", faker), null, "свойство Юникода");
        assert.equal(generateFromPattern("^[a-$", faker), null, "битый класс");
        assert.equal(generateFromPattern("^(abc$", faker), null, "незакрытая группа");
    });

    it("детерминирован: одно зерно даёт одинаковые значения", () => {
        const pattern = "^[а-яА-ЯЁё]+-[\\d]{3}$";
        const first = generateFromPattern(pattern, createFaker(7));
        const second = generateFromPattern(pattern, createFaker(7));
        assert.equal(first, second);
    });

    it("укладывается в минимальную длину после повторных попыток", () => {
        // `+` даёт 1..8 символов, minLength 6 требует нескольких попыток
        const faker = createFaker(3);
        const regExp = /^[a-z]{6,}$/;
        let attempts = 0;
        let value = "";
        while (attempts < 50 && !regExp.test(value)) {
            value = generateFromPattern("^[a-z]+$", faker);
            attempts += 1;
        }
        assert.ok(regExp.test(value));
    });
});
