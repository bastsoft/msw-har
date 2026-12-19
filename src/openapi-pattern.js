/**
 * Генерация строк по регулярному выражению из `pattern` JSON Schema.
 *
 * `faker.helpers.fromRegExp` в @faker-js/faker 10.6 не подошёл: на паттернах
 * из source/bananza-openapi.yaml он не раскрыл `\d` и упал на кириллице
 * («Cannot get value from empty dataset»). Поэтому здесь собственный разбор
 * базового синтаксиса: якоря, классы с диапазонами, `\d` `\w` `\s` (и заглавные),
 * группы, альтернативы, квантификаторы. Заглядывания пропускаются, ссылки на
 * группы и `\p{...}` не поддерживаются.
 *
 * Любой результат проверяется через `new RegExp(pattern)`, поэтому неверная
 * строка не может попасть в ответ.
 */

// Повтор `*` / `+` без верхней границы не длиннее этого числа
const MAX_REPEAT = 8;
// Явные `{m,n}` длиннее этого не генерируем
const MAX_EXPLICIT_REPEAT = 1000;
// Большие диапазоны классов (например `\u0000-\uFFFF`) прореживаем
const MAX_CLASS_SIZE = 2000;

const range = (start, end, step = 1) => {
    const count = Math.floor((end - start) / step) + 1;
    return Array.from({ length: Math.max(count, 0) }, (_, index) => start + index * step);
};

const DIGITS = range(48, 57);
const LATIN = [...range(65, 90), ...range(97, 122)];
const CYRILLIC = [...range(0x0410, 0x042f), ...range(0x0430, 0x044f), 0x0401, 0x0451];
const WHITESPACE = [32, 9, 10, 13];
// Буквы (латиница, кириллица), цифры, пробел, "-", ".", "_"
const ANY_CHARS = [...LATIN, ...CYRILLIC, ...DIGITS, 32, 45, 46, 95];
const WORD_CHARS = [...LATIN, ...DIGITS, 95];

const SHORTHANDS = {
    d: { codes: DIGITS },
    D: { codes: DIGITS, negate: true },
    w: { codes: WORD_CHARS },
    W: { codes: WORD_CHARS, negate: true },
    s: { codes: WHITESPACE },
    S: { codes: WHITESPACE, negate: true },
};

const CONTROL_CHARS = {
    n: "\n",
    t: "\t",
    r: "\r",
    f: "\f",
    v: "\v",
    0: "\0",
};

// Ссылки на группы (`\1`, `\k<name>`) и свойства Юникода (`\p{L}`)
const UNSUPPORTED_ESCAPES = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "k", "p", "P"]);

const EMPTY = { type: "empty" };

/**
 * Кодовые точки символа-класса после учёта отрицания.
 *
 * @param {{codes: number[], negate?: boolean}} atom
 * @returns {number[]}
 */
const expandAtom = (atom) => {
    const codes = atom.negate
        ? ANY_CHARS.filter((code) => !atom.codes.includes(code))
        : atom.codes;
    if (codes.length === 0) {
        throw new Error("Пустой набор символов");
    }
    return codes;
};

/**
 * Длина символа в UTF-16 кодовых единицах (2 для суррогатных пар).
 *
 * @param {string} char
 * @returns {number}
 */
const charSize = (char) => (char.codePointAt(0) > 0xffff ? 2 : 1);

/**
 * Добавляет диапазон кодовых точек в набор, прореживая слишком большие.
 *
 * @param {Set<number>} target
 * @param {number} start
 * @param {number} end
 */
const addRange = (target, start, end) => {
    if (start > end) {
        throw new Error("Диапазон класса идёт в обратном порядке");
    }
    const step = Math.max(1, Math.ceil((end - start + 1) / MAX_CLASS_SIZE));
    range(start, end, step).forEach((code) => target.add(code));
};

/**
 * Разбор регулярного выражения в дерево и генерация по нему.
 */
class PatternParser {
    /**
     * @param {string} pattern
     */
    constructor(pattern) {
        this.pattern = pattern;
        this.index = 0;
    }

    /**
     * Разбирает выражение целиком.
     *
     * @returns {object} — корень дерева
     * @throws {Error} — на неподдерживаемом или битом синтаксисе
     */
    parse() {
        const node = this.parseAlternation();
        if (this.index < this.pattern.length) {
            throw new Error(`Неожиданный символ "${this.pattern[this.index]}"`);
        }
        return node;
    }

    /**
     * Символ на смещении от текущей позиции.
     *
     * @param {number} offset
     * @returns {string|undefined}
     */
    peek(offset = 0) {
        return this.pattern[this.index + offset];
    }

    /**
     * `a|b|c` — выбирается одна ветка.
     *
     * @returns {object}
     */
    parseAlternation() {
        const branches = [this.parseConcat()];
        while (this.peek() === "|") {
            this.index += 1;
            branches.push(this.parseConcat());
        }
        return branches.length === 1 ? branches[0] : { type: "alternation", branches };
    }

    /**
     * Последовательность узлов до `|`, `)` или конца выражения.
     *
     * @returns {object}
     */
    parseConcat() {
        const nodes = [];
        while (this.peek() !== undefined && this.peek() !== "|" && this.peek() !== ")") {
            nodes.push(this.parseRepeat());
        }
        return nodes.length === 1 ? nodes[0] : { type: "concat", nodes };
    }

    /**
     * Узел с возможным квантификатором.
     *
     * @returns {object}
     */
    parseRepeat() {
        const node = this.parseAtom();
        const quantifier = this.parseQuantifier();
        if (quantifier === null || node.type === "empty") {
            return node;
        }
        return { type: "repeat", node, ...quantifier };
    }

    /**
     * Квантификатор после узла: `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}`.
     * Жадный (`?`) и захватывающий (`+`) модификаторы пропускаются.
     *
     * @returns {{min: number, max: number}|null}
     */
    parseQuantifier() {
        const simple = { "*": [0, MAX_REPEAT], "+": [1, MAX_REPEAT], "?": [0, 1] }[this.peek()];
        if (simple) {
            this.index += 1;
            this.skipModifier();
            return { min: simple[0], max: simple[1] };
        }

        if (this.peek() === "{") {
            const match = /^\{(\d+)(,(\d*)?)?\}/.exec(this.pattern.slice(this.index));
            if (match === null) {
                return null;
            }
            this.index += match[0].length;
            this.skipModifier();

            const min = Number(match[1]);
            let max = min;
            if (match[2] !== undefined) {
                // {n,} — без верхней границы: группа цифр не участвует в матче (null)
                max = match[3] ? Number(match[3]) : min + MAX_REPEAT;
            }
            if (min > max || max > MAX_EXPLICIT_REPEAT) {
                throw new Error(`Неподдерживаемый квантификатор "${match[0]}"`);
            }
            return { min, max };
        }

        return null;
    }

    /**
     * Пропуск `?` (ленивый) или `+` (захватывающий) после квантификатора.
     */
    skipModifier() {
        if (this.peek() === "?" || this.peek() === "+") {
            this.index += 1;
        }
    }

    /**
     * Один узел: якорь, группа, класс, экранирование или литерал.
     *
     * @returns {object}
     */
    parseAtom() {
        const char = this.peek();

        if (char === "^" || char === "$") {
            this.index += 1;
            return EMPTY;
        }
        if (char === "(") {
            return this.parseGroup();
        }
        if (char === "[") {
            return this.parseClass();
        }
        if (char === "\\") {
            return this.parseEscapeNode();
        }
        if (char === ".") {
            this.index += 1;
            return { type: "class", codes: ANY_CHARS };
        }

        this.index += 1;
        return { type: "literal", value: char };
    }

    /**
     * Группа `(...)`, `(?:...)`, `(?<name>...)` либо заглядывание.
     *
     * @returns {object}
     */
    parseGroup() {
        this.index += 1;
        let isLookaround = false;

        if (this.peek() === "?") {
            const next = this.peek(1);
            const lookarounds = ["=", "!"];
            const lookbehinds = ["<"];
            if (next === ":") {
                this.index += 2;
            } else if (lookarounds.includes(next)) {
                isLookaround = true;
                this.index += 2;
            } else if (lookbehinds.includes(next) && lookarounds.includes(this.peek(2))) {
                isLookaround = true;
                this.index += 3;
            } else if (next === "<" || next === "P") {
                const end = this.pattern.indexOf(">", this.index);
                if (end === -1) {
                    throw new Error("Не закрыто имя группы");
                }
                this.index = end + 1;
            } else {
                throw new Error(`Неподдерживаемый синтаксис "(?${next ?? ""}"`);
            }
        }

        const node = this.parseAlternation();
        if (this.peek() !== ")") {
            throw new Error("Не закрыта скобка группы");
        }
        this.index += 1;

        // Заглядывание — утверждение, символов не даёт
        return isLookaround ? EMPTY : node;
    }

    /**
     * Символьный класс `[...]`, в том числе отрицательный `[^...]`.
     *
     * @returns {{type: "class", codes: number[]}}
     */
    parseClass() {
        this.index += 1;
        const negated = this.peek() === "^";
        if (negated) {
            this.index += 1;
        }

        const chars = new Set();
        let isFirst = true;
        while (this.peek() !== undefined && (this.peek() !== "]" || isFirst)) {
            isFirst = false;
            const start = this.parseClassAtom();

            const isRange = this.peek() === "-" && this.peek(1) !== undefined && this.peek(1) !== "]";
            if (isRange) {
                this.index += 1;
                const end = this.parseClassAtom();
                if (start.length !== 1 || end.length !== 1) {
                    throw new Error("Диапазон класса с сокращением `\\d` или `\\w`");
                }
                addRange(chars, start[0], end[0]);
            } else {
                start.forEach((code) => chars.add(code));
            }
        }

        if (this.peek() !== "]") {
            throw new Error("Не закрыт символьный класс");
        }
        this.index += 1;

        const codes = negated
            ? ANY_CHARS.filter((code) => !chars.has(code))
            : [...chars];
        if (codes.length === 0) {
            throw new Error("Пустой символьный класс");
        }
        return { type: "class", codes };
    }

    /**
     * Элемент класса: литерал, экранирование или сокращение `\d` `\w` `\s`.
     *
     * @returns {number[]} — кодовые точки
     */
    parseClassAtom() {
        if (this.peek() !== "\\") {
            const char = this.pattern[this.index];
            this.index += charSize(char);
            return [char.codePointAt(0)];
        }

        this.index += 1;
        const escaped = this.peek();
        if (escaped === undefined) {
            throw new Error("Одинокий обратный слеш");
        }
        this.index += 1;

        if (SHORTHANDS[escaped]) {
            return expandAtom(SHORTHANDS[escaped]);
        }
        if (UNSUPPORTED_ESCAPES.has(escaped) || escaped === "B") {
            throw new Error(`Неподдерживаемое экранирование "\\${escaped}"`);
        }
        if (escaped === "u" || escaped === "x") {
            const char = this.readUnicodeEscape(escaped);
            return [...char].map((symbol) => symbol.codePointAt(0));
        }
        if (CONTROL_CHARS[escaped] !== undefined) {
            return [CONTROL_CHARS[escaped].codePointAt(0)];
        }
        if (escaped === "b") {
            return [8];
        }
        return [escaped.codePointAt(0)];
    }

    /**
     * Экранирование вне класса: литерал, сокращение или утверждение `\b` `\B`.
     *
     * @returns {object}
     */
    parseEscapeNode() {
        if (SHORTHANDS[this.peek(1)]) {
            this.index += 2;
            return { type: "class", codes: expandAtom(SHORTHANDS[this.pattern[this.index - 1]]) };
        }
        if (this.peek(1) === "b" || this.peek(1) === "B") {
            this.index += 2;
            return EMPTY;
        }

        const codes = this.parseClassAtom();
        return { type: "literal", value: String.fromCodePoint(...codes) };
    }

    /**
     * Читает `\uXXXX`, `\u{X...}` или `\xXX` после уже прочитанного `u`/`x`.
     *
     * @param {string} kind — `u` или `x`
     * @returns {string}
     */
    readUnicodeEscape(kind) {
        const braces = kind === "u" && this.peek() === "{";
        const length = braces ? null : kind === "u" ? 4 : 2;
        if (braces) {
            this.index += 1;
        }
        const hex = braces
            ? this.pattern.slice(this.index, this.pattern.indexOf("}", this.index))
            : this.pattern.slice(this.index, this.index + length);
        if (!/^([0-9a-fA-F]+)$/.test(hex)) {
            throw new Error(`Битая escape-последовательность "\\${kind}"`);
        }
        this.index += braces ? hex.length + 1 : length;
        return String.fromCodePoint(Number.parseInt(hex, 16));
    }
}

/**
 * Генерация строки по узлу дерева.
 *
 * @param {object} node
 * @param {object} faker
 * @returns {string}
 */
const generateNode = (node, faker) => {
    const generators = {
        empty: () => "",
        literal: () => node.value,
        class: () => String.fromCodePoint(faker.helpers.arrayElement(node.codes)),
        concat: () => node.nodes.map((child) => generateNode(child, faker)).join(""),
        alternation: () => generateNode(faker.helpers.arrayElement(node.branches), faker),
        repeat: () => {
            const count = faker.number.int({ min: node.min, max: node.max });
            return Array.from({ length: count }, () => generateNode(node.node, faker)).join("");
        },
    };
    return generators[node.type]();
};

/**
 * Первая подходящая строка из последовательных попыток.
 *
 * @param {RegExp} regExp
 * @param {() => string|null} generate
 * @param {number} attemptsLeft
 * @returns {string|null}
 */
const findMatch = (regExp, generate, attemptsLeft) => {
    if (attemptsLeft === 0) {
        return null;
    }
    const value = generate();
    if (value !== null && regExp.test(value)) {
        return value;
    }
    return findMatch(regExp, generate, attemptsLeft - 1);
};

/**
 * Генерирует строку, подходящую под `pattern`.
 *
 * @param {string} pattern — регулярное выражение из JSON Schema
 * @param {object} faker — экземпляр faker с зёрном (для воспроизводимости)
 * @param {number} attempts — сколько раз пробовать, если проверка не прошла
 * @returns {string|null} — строка или null, если синтаксис не поддерживается
 */
export const generateFromPattern = (pattern, faker, attempts = 10) => {
    let ast;
    let regExp;
    try {
        ast = new PatternParser(pattern).parse();
        regExp = new RegExp(pattern);
    } catch {
        return null;
    }

    return findMatch(regExp, () => {
        try {
            return generateNode(ast, faker);
        } catch {
            return null;
        }
    }, attempts);
};
