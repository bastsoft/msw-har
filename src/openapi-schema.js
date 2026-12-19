import { Faker, en, ru } from "@faker-js/faker";
import { generateFromPattern } from "./openapi-pattern.js";

// Защита от бесконечной вложенности рекурсивных схем
const MAX_DEPTH = 20;
// Попыток на каждую стратегию подбора строки
const ATTEMPTS = 5;
// Точка отсчёта дат: фиксированная, чтобы фикстуры не зависели от дня генерации.
// Даты уходят в будущее от неё на срок до DATE_RANGE_DAYS.
const DATE_ANCHOR = Date.UTC(2030, 0, 1);
const DATE_RANGE_DAYS = 30;

const CYRILLIC_LETTERS = "абвгдежзиклмнопрстуфхцчшщыэюя";

/**
 * FNV-1a 32-бит: зерно для faker по строке.
 *
 * @param {string} text
 * @returns {number}
 */
export const createHash = (text) => {
    let hash = 0x811c9dc5;
    Array.from(text).forEach((char) => {
        hash ^= char.codePointAt(0);
        hash = Math.imul(hash, 0x01000193);
    });
    return hash >>> 0;
};

/**
 * Два экземпляра faker с одним зерном.
 *
 * `faker` — русская локаль: имена, города, тексты. `plainFaker` — только латиница:
 * для адресов, доменов и логинов, где ru-локаль выдаёт кириллические домены (`.онлайн`).
 *
 * @param {number} seed
 * @returns {{faker: object, plainFaker: object}}
 */
export const createFakers = (seed) => ({
    faker: new Faker({ locale: [ru, en], seed }),
    plainFaker: new Faker({ locale: [en], seed }),
});

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Декодирование ключа JSON Pointer (`~1` → `/`, `~0` → `~`).
 *
 * @param {string} key
 * @returns {string}
 */
const decodePointerToken = (key) => key.replace(/~1/g, "/").replace(/~0/g, "~");

/**
 * Значение локальной ссылки `#/components/...` в спецификации.
 *
 * @param {object} spec — вся спецификация
 * @param {string} ref
 * @returns {*}
 * @throws {Error} — внешняя ссылка или ссылка ни на что
 */
export const resolveRef = (spec, ref) => {
    if (typeof ref !== "string" || !ref.startsWith("#/")) {
        throw new Error(`Поддерживаются только локальные ссылки "#/...": ${ref}`);
    }
    const target = ref
        .slice(2)
        .split("/")
        .map(decodePointerToken)
        .reduce((node, key) => (isPlainObject(node) || Array.isArray(node) ? node[key] : undefined), spec);
    if (target === undefined) {
        throw new Error(`Ссылка не найдена: ${ref}`);
    }
    return target;
};

/**
 * Подмена `$ref` значением из спецификации. Соседние с `$ref` ключи
 * имеют приоритет (так работает OpenAPI 3.1).
 *
 * @param {object} spec
 * @param {*} node
 * @param {string[]} stack — пройденные ссылки, для защиты от цикла
 * @returns {*}
 */
export const followRef = (spec, node, stack = []) => {
    if (!isPlainObject(node) || node.$ref === undefined) {
        return node;
    }
    if (stack.includes(node.$ref)) {
        throw new Error(`Циклическая ссылка: ${[...stack, node.$ref].join(" → ")}`);
    }
    const { $ref, ...siblings } = node;
    return { ...followRef(spec, resolveRef(spec, $ref), [...stack, $ref]), ...siblings };
};

/**
 * Слияние схем `allOf`: свойства объединяются, `required` складываются.
 *
 * @param {object} target
 * @param {object} source
 * @returns {object}
 */
const mergeSchemas = (target, source) => ({
    ...target,
    ...source,
    properties: { ...target.properties, ...source.properties },
    required: [...new Set([...(target.required ?? []), ...(source.required ?? [])])],
});

/**
 * Тип значения по схеме. Массив типов (`[string, "null"]`) даёт первый не-null;
 * без `type` тип выводится из ключей.
 *
 * @param {object} schema
 * @returns {string|null}
 */
const detectType = (schema) => {
    const types = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter(Boolean);
    const nonNull = types.filter((type) => type !== "null");
    if (nonNull.length > 0) {
        return nonNull[0];
    }
    if (types.includes("null")) {
        return "null";
    }
    if (schema.properties !== undefined || schema.required !== undefined) {
        return "object";
    }
    if (schema.items !== undefined) {
        return "array";
    }
    if (["pattern", "minLength", "maxLength", "format"].some((key) => key in schema)) {
        return "string";
    }
    if (["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"].some((key) => key in schema)) {
        return "number";
    }
    return null;
};

/**
 * Общий `uuid` для свойства с одним именем во всех ответах мока:
 * `application_id` в разных операциях не должен различаться.
 *
 * Операции генерируются разными faker'ами, поэтому значение нельзя брать
 * из текущего — оно зависело бы от порядка генерации. Зерно зависит только
 * от имени свойства, а не от операции.
 *
 * @param {object} context
 * @returns {string}
 */
const sharedUuid = (context) => {
    if (context.propertyName === null) {
        return context.faker.string.uuid();
    }
    const key = `uuid:${context.propertyName}`;
    if (!context.shared.has(key)) {
        context.shared.set(key, new Faker({ locale: [en], seed: createHash(`${context.sharedSeed}:${context.propertyName}`) }).string.uuid());
    }
    return context.shared.get(key);
};

/**
 * Дата в будущем от фиксированной точки: детерминирована между запусками.
 *
 * @param {object} faker
 * @returns {Date}
 */
const upcomingDate = ({ faker }) => new Date(DATE_ANCHOR + faker.number.int({ min: 0, max: DATE_RANGE_DAYS * 24 * 60 * 60 * 1000 }));

/**
 * Генераторы по `format`.
 */
const FORMAT_GENERATORS = {
    "date-time": (context) => upcomingDate(context).toISOString(),
    date: (context) => upcomingDate(context).toISOString().slice(0, 10),
    time: (context) => upcomingDate(context).toISOString().slice(11),
    email: ({ faker }) => faker.internet.email(),
    "idn-email": ({ faker }) => faker.internet.email(),
    hostname: ({ plainFaker }) => plainFaker.internet.domainName(),
    uri: ({ plainFaker }) => plainFaker.internet.url(),
    "uri-reference": ({ plainFaker }) => plainFaker.internet.url(),
    url: ({ plainFaker }) => plainFaker.internet.url(),
    uuid: sharedUuid,
    ipv4: ({ plainFaker }) => plainFaker.internet.ipv4(),
    ipv6: ({ plainFaker }) => plainFaker.internet.ipv6(),
    username: ({ plainFaker }) => plainFaker.internet.userName(),
    password: ({ plainFaker }) => plainFaker.internet.password(),
    byte: ({ plainFaker }) => Buffer.from(plainFaker.lorem.word()).toString("base64"),
    binary: ({ plainFaker }) => Buffer.from(plainFaker.lorem.word()).toString("hex").toUpperCase(),
};

/**
 * Генераторы по имени свойства. Каждый результат проверяется против `pattern`
 * и длин, поэтому кириллическое имя проходит в кириллический паттерн,
 * а при несовпадении срабатывает следующая стратегия.
 */
const NAME_GENERATORS = [
    [/e[-_]?mail/i, ({ faker }) => faker.internet.email()],
    [/phonen|mobile|msisdn/i, ({ faker }) => faker.phone.number()],
    [/^(uuid|guid)$|[_-](uuid|guid)$/i, sharedUuid],
    [/_id$/i, sharedUuid],
    [/^(city|settlement|town|place|.*_place)$/i, ({ faker }) => faker.location.city()],
    [/^(region|state)$/i, ({ faker }) => faker.location.state()],
    [/^street(_name|_address)?$/i, ({ faker }) => faker.location.street()],
    [/^country/i, ({ faker }) => faker.location.country()],
    [/^(zip|postal)(_code)?$/i, ({ faker }) => faker.location.zipCode()],
    [/^(house|building)(_number)?$/i, ({ faker }) => faker.location.buildingNumber()],
    [/^(flat|apartment)$/i, ({ faker }) => String(faker.number.int({ min: 1, max: 300 }))],
    [/^(first_?name|given_?name|name)$/i, ({ faker }) => faker.person.firstName()],
    [/^(last_?name|sur?name|family_?name)$/i, ({ faker }) => faker.person.lastName()],
    [/^(patronymic|middle_?name)$/i, ({ faker }) => faker.person.middleName()],
    [/^(title|subject|summary|message|description|text|comment|note)s?$|[_-](message|description|comment)$/i, ({ faker }) => faker.lorem.sentence()],
];

// Суммы и количества: границы по умолчанию, когда в схеме нет minimum/maximum
const AMOUNT_LIKE = /amount|price|sum|total|cost|salary|income|balance|budget/i;
const COUNT_LIKE = /count|quantity|qty|term|duration|age|size|length|_seconds|_secs|_minutes|attempts|retry|expires|limit|offset|page/i;

/**
 * Проверка строки против ограничений схемы. Битый `pattern` не мешает.
 *
 * @param {*} value
 * @param {object} schema
 * @returns {boolean}
 */
const isValidString = (value, schema) => {
    if (typeof value !== "string") {
        return false;
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
        return false;
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        return false;
    }
    if (schema.pattern !== undefined) {
        try {
            if (!new RegExp(schema.pattern).test(value)) {
                return false;
            }
        } catch {
            return true;
        }
    }
    return true;
};

/**
 * До `ATTEMPTS` значений стратегии до первого прошедшего проверку.
 *
 * @param {() => *} generate
 * @param {object} schema
 * @returns {string|null}
 */
const tryStrategy = (generate, schema) => {
    const attempt = (left) => {
        if (left === 0) {
            return null;
        }
        const value = generate();
        return isValidString(value, schema) ? value : attempt(left - 1);
    };
    return attempt(ATTEMPTS);
};

/**
 * Строка без опоры на формат, имя и паттерн: русские слова нужной длины.
 *
 * @param {object} schema
 * @param {object} context
 * @returns {string}
 */
const generateGenericString = (schema, { faker }) => {
    const minLength = schema.minLength ?? 0;
    const maxLength = schema.maxLength ?? Math.max(minLength, 20);
    const target = Math.max(Math.min(8, maxLength), minLength);
    let value = faker.lorem.words(Math.max(1, Math.ceil(target / 6))).slice(0, maxLength);
    if (value.length < minLength) {
        value += faker.string.fromCharacters(CYRILLIC_LETTERS, minLength - value.length);
    }
    return value;
};

/**
 * Строка: format → имя свойства → pattern → общий вариант.
 *
 * @param {object} schema
 * @param {object} context
 * @returns {string}
 */
const generateString = (schema, context) => {
    const formatGenerator = FORMAT_GENERATORS[schema.format];
    const nameGenerator = NAME_GENERATORS.find(([regex]) => regex.test(context.propertyName ?? ""))?.[1];
    const strategies = [
        formatGenerator && (() => formatGenerator(context)),
        nameGenerator && (() => nameGenerator(context)),
        schema.pattern !== undefined && (() => generateFromPattern(schema.pattern, context.faker)),
    ].filter(Boolean);

    const valid = strategies.map((strategy) => tryStrategy(strategy, schema)).find((value) => value !== null);
    return valid ?? generateGenericString(schema, context);
};

/**
 * Границы числа: из схемы либо по имени свойства.
 *
 * @param {object} schema
 * @param {string|null} propertyName
 * @returns {{min: number, max: number}}
 */
const resolveBounds = (schema, propertyName) => {
    const name = propertyName ?? "";
    const defaults = AMOUNT_LIKE.test(name) ? [100, 100000] : COUNT_LIKE.test(name) ? [1, 60] : [1, 1000];

    const hasMin = schema.minimum !== undefined;
    let min = hasMin ? schema.minimum : defaults[0];
    if (typeof schema.exclusiveMinimum === "number") {
        min = schema.exclusiveMinimum + 1;
    } else if (schema.exclusiveMinimum === true && hasMin) {
        min = schema.minimum + 1;
    }

    const hasMax = schema.maximum !== undefined;
    let max = hasMax ? schema.maximum : min + (defaults[1] - defaults[0]);
    if (typeof schema.exclusiveMaximum === "number") {
        max = schema.exclusiveMaximum - 1;
    } else if (schema.exclusiveMaximum === true && hasMax) {
        max = schema.maximum - 1;
    }

    return min <= max ? { min, max } : { min: max, max: min };
};

/**
 * Число или целое.
 *
 * @param {object} schema
 * @param {object} context
 * @returns {number}
 */
const generateNumber = (schema, context) => {
    const { min, max } = resolveBounds(schema, context.propertyName);
    const { faker } = context;
    const multiple = schema.multipleOf ?? 1;
    let value = detectType(schema) === "integer"
        ? faker.number.int({ min, max })
        : faker.number.float({ min, max, fractionDigits: 2 });
    value = Math.min(max, Math.max(min, Math.round(value / multiple) * multiple));
    return detectType(schema) === "integer" ? Math.round(value) : value;
};

/**
 * Объект: все свойства (обязательные и необязательные), чтобы фронт видел
 * полную форму. Без `properties` — одна запись по `additionalProperties`.
 *
 * @param {object} schema
 * @param {object} context
 * @returns {object}
 */
const generateObject = (schema, context) => {
    const result = {};
    Object.entries(schema.properties ?? {}).forEach(([key, propertySchema]) => {
        result[key] = generateExample(propertySchema, { ...context, propertyName: key, depth: context.depth + 1 });
    });

    if (Object.keys(result).length === 0 && isPlainObject(schema.additionalProperties)) {
        const key = context.propertyName === null ? "key" : context.propertyName.replace(/s$/, "");
        result[key] = generateExample(schema.additionalProperties, { ...context, propertyName: key, depth: context.depth + 1 });
    }
    return result;
};

/**
 * Массив: `minItems` элементов (по умолчанию один), не больше `maxItems`.
 *
 * @param {object} schema
 * @param {object} context
 * @returns {Array}
 */
const generateArray = (schema, context) => {
    const minItems = schema.minItems ?? 1;
    const maxItems = schema.maxItems ?? minItems;
    return Array.from({ length: Math.min(minItems, maxItems) }, () => (
        generateExample(schema.items ?? true, { ...context, propertyName: null, depth: context.depth + 1 })
    ));
};

/**
 * Первая схема из `oneOf`/`anyOf` — не `null`, если есть выбор.
 *
 * @param {object} schema
 * @param {object} spec
 * @returns {object|null}
 */
const pickVariant = (schema, spec) => {
    const variants = schema.oneOf ?? schema.anyOf;
    if (!Array.isArray(variants) || variants.length === 0) {
        return null;
    }
    const resolved = variants.map((variant) => followRef(spec, variant));
    return resolved.find((variant) => detectType(variant) !== "null") ?? resolved[0];
};

/**
 * Пример значения по схеме JSON Schema (диалект OpenAPI 3.1).
 *
 * Приоритет: `const` → `examples`/`example` → `enum` (первое значение) →
 * `default` → генерация faker'ом по формату, имени свойства, паттерну и типу.
 * `const` важнее примера: пример, противоречащий `const`, невалиден по схеме.
 * Несколько стратегий строки проверяются против `pattern` и длин.
 *
 * @param {object} schema
 * @param {object} context
 * @param {object} context.spec — спецификация для `$ref`
 * @param {object} context.faker — faker русской локали
 * @param {object} context.plainFaker — faker латиницы
 * @param {Map<string, string>} [context.shared] — общие значения свойств
 * @param {string|null} [context.propertyName] — имя свойства
 * @param {number} [context.depth]
 * @returns {*}
 */
export const generateExample = (schema, context = {}) => {
    const depth = context.depth ?? 0;
    const shared = context.shared ?? new Map();
    const current = { ...context, shared, depth, propertyName: context.propertyName ?? null };

    if (depth > MAX_DEPTH) {
        return null;
    }
    if (schema === true || schema === undefined) {
        return {};
    }
    if (schema === false || schema === null) {
        return null;
    }

    const resolved = followRef(current.spec, schema);

    // Пустая схема — «что угодно»: отдаём пустой объект, а не null,
    // чтобы у свойства было видимое значение
    if (Object.keys(resolved).length === 0) {
        return {};
    }

    if (resolved.const !== undefined) {
        return resolved.const;
    }
    const examples = Array.isArray(resolved.examples)
        ? resolved.examples
        : Object.values(resolved.examples ?? {}).map((example) => (isPlainObject(example) && "value" in example ? example.value : example));
    if (examples.length > 0) {
        return examples[0];
    }
    if (resolved.example !== undefined) {
        return resolved.example;
    }
    if (Array.isArray(resolved.enum) && resolved.enum.length > 0) {
        return resolved.enum[0];
    }
    if (resolved.default !== undefined) {
        return resolved.default;
    }

    if (Array.isArray(resolved.allOf)) {
        const { allOf, ...rest } = resolved;
        const merged = allOf.map((part) => followRef(current.spec, part)).reduce(mergeSchemas, rest);
        return generateExample(merged, current);
    }
    const variant = pickVariant(resolved, current.spec);
    if (variant !== null) {
        return generateExample(variant, { ...current, depth: depth + 1 });
    }

    const generators = {
        string: generateString,
        number: generateNumber,
        integer: generateNumber,
        boolean: () => resolved.default ?? false,
        null: () => null,
        object: generateObject,
        array: generateArray,
    };
    const type = detectType(resolved);
    return generators[type] ? generators[type](resolved, current) : null;
};
