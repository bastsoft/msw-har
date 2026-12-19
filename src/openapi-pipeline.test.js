import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import express from "express";
import { createMiddleware } from "@mswjs/http-middleware";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Папка внутри node_modules: из сгенерированного handlers.js должен резолвиться msw
const TMP_ROOT = path.join(ROOT, "node_modules", ".cache", "openapi-test");
const SPEC = `
openapi: 3.1.0
info:
  title: test
  version: 1.0.0
paths:
  /api/v1/items:
    post:
      operationId: createItem
      responses:
        '201':
          description: Создан
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Item'
        '422':
          description: Ошибка
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Error'
  /api/v1/items/{item_id}:
    get:
      operationId: getItem
      parameters:
        - $ref: '#/components/parameters/ItemId'
      responses:
        '200':
          description: Ok
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Item'
        '404':
          description: Нет
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/Error'
  /api/v1/items/{item_id}/done:
    put:
      operationId: doneItem
      parameters:
        - name: item_id
          in: path
          required: true
          schema:
            type: string
      responses:
        '204':
          description: Без тела
  /healthcheck:
    get:
      operationId: healthcheck
      responses:
        '200':
          description: Ok
          content:
            text/plain:
              schema:
                type: string
                const: OK
components:
  parameters:
    ItemId:
      name: item_id
      in: path
      required: true
      schema:
        type: string
  schemas:
    Item:
      type: object
      required: [item_id, status, next_step]
      properties:
        item_id:
          type: string
          format: uuid
        status:
          type: string
          enum: [draft, done]
        next_step:
          type: string
        note:
          type: string
    Error:
      type: object
      required: [message]
      properties:
        message:
          type: string
          examples: ['Не найдено']
`;

const CONFIG = `
export default {
    openapi: {
        "spec-session": {
            sessionCookie: true,
            state: [
                { name: "item_id", generate: "uuid" },
                { name: "status", initial: "draft" },
                { name: "next_step", initial: "first" }
            ],
            operations: {
                doneItem: { set: [{ next_step: "second" }, { status: "done", next_step: null }] },
                getItem: { set: { note: "polled" } },
                unknownOperation: { set: { status: "x" } }
            }
        },
        "spec-static": {
            state: [{ name: "status", initial: "custom" }]
        }
    }
}
`;

/**
 * Запуск скрипта генерации и проверка кода возврата.
 *
 * @param {string[]} args
 * @returns {{stdout: string, stderr: string}}
 */
const run = (args) => {
    const result = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8" });
    assert.equal(result.status, 0, `скрипт упал: ${result.stderr}`);
    return result;
};

/**
 * Генерация мока из спецификации в папку внутри TMP_ROOT.
 *
 * @param {string} name — имя мока (и имя файла спеки без расширения)
 * @param {string} [subDir] — подпапка для файлов (по умолчанию — имя мока)
 * @returns {{mockDir: string, stderr: string}}
 */
const generate = (name, subDir = name) => {
    const dir = path.join(TMP_ROOT, subDir);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const specPath = path.join(dir, `${name}.yaml`);
    const configPath = path.join(dir, "msw-har.config.js");
    const mockDir = path.join(dir, "mock");
    fs.writeFileSync(specPath, SPEC);
    fs.writeFileSync(configPath, CONFIG);
    run(["src/unopenapi.js", specPath, "-mocks-dir", mockDir]);
    const { stderr } = run(["src/create-handlers-openapi.js", mockDir, "-conf", configPath, "-mock", name]);
    return { mockDir, stderr };
};

/**
 * Сервер как в server-all.js: мок под префиксом и мост cookie ↔ x-mock-session.
 *
 * @param {string} mockDir
 * @returns {Promise<{baseUrl: string, close: () => void}>}
 */
const startServer = async (mockDir) => {
    const { handlers } = await import(path.join(mockDir, "handlers.js"));
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
        const match = (req.headers.cookie || "").match(/(?:^|;\s*)mock-session=([^;]+)/);
        if (match) {
            req.headers["x-mock-session"] = match[1];
        }
        const writeHead = res.writeHead.bind(res);
        res.writeHead = function (statusCode, statusMessage, headers) {
            const sessionId = res.getHeader("x-mock-session");
            if (sessionId) {
                res.removeHeader("x-mock-session");
                res.setHeader("Set-Cookie", `mock-session=${sessionId}; Path=/; HttpOnly`);
            }
            return writeHead(statusCode, statusMessage, headers);
        };
        next();
    });
    app.use("/mock", createMiddleware(...handlers));

    const server = await new Promise((resolve) => {
        const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
    });
    const { port } = server.address();
    return {
        baseUrl: `http://127.0.0.1:${port}/mock`,
        close: () => server.close(),
    };
};

describe("генерация мока из OpenAPI-спецификации", () => {
    let server;
    let baseUrl;
    let mockDir;
    let handlersStderr;

    before(async () => {
        ({ mockDir, stderr: handlersStderr } = generate("spec-session"));
        server = await startServer(mockDir);
        baseUrl = server.baseUrl;
    });

    after(() => {
        server?.close();
        fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    });

    it("файлы фикстур и манифест на своих местах", () => {
        const operations = JSON.parse(fs.readFileSync(path.join(mockDir, "operations.json"), "utf8"));
        assert.deepEqual(operations.map((operation) => operation.operationId), ["createItem", "getItem", "doneItem", "healthcheck"]);
        const created = operations[0];
        assert.equal(created.defaultStatus, 201, "первый 2xx ответ в порядке файла");
        assert.deepEqual(created.responses.map((response) => response.code), [201, 422]);
        assert.deepEqual(created.pathParams, []);
        assert.deepEqual(operations[1].pathParams, ["item_id"], "параметр по $ref на components/parameters");
        assert.deepEqual(operations[2].pathParams, ["item_id"], "параметр из parameters операции");
        assert.ok(fs.existsSync(path.join(mockDir, "getItem", "response-404.json")));
        assert.ok(fs.existsSync(path.join(mockDir, "healthcheck", "response-200.txt")), "text/plain → .txt");
        assert.equal(fs.existsSync(path.join(mockDir, "doneItem", "response-204.json")), false, "204 без тела — без файла");
        assert.equal(fs.existsSync(path.join(mockDir, "getItem", "request.json")), false, "у GET нет тела запроса");
    });

    it("примеры в фикстурах соответствуют схеме: examples, const, format", () => {
        const notFound = JSON.parse(fs.readFileSync(path.join(mockDir, "getItem", "response-404.json"), "utf8"));
        assert.equal(notFound.message, "Не найдено");
        const health = fs.readFileSync(path.join(mockDir, "healthcheck", "response-200.txt"), "utf8");
        assert.equal(health, "OK");
        const item = JSON.parse(fs.readFileSync(path.join(mockDir, "getItem", "response-200.json"), "utf8"));
        assert.match(item.item_id, /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/);
    });

    it("неизвестная операция в конфиге предупреждается, а не падает", () => {
        assert.match(handlersStderr, /operations\.unknownOperation/);
    });

    it("генерация детерминирована: повторный запуск с тем же именем мока даёт те же файлы", () => {
        const before = fs.readFileSync(path.join(mockDir, "getItem", "response-200.json"), "utf8");
        const { mockDir: again } = generate("spec-session", "spec-session-again");
        assert.equal(fs.readFileSync(path.join(again, "getItem", "response-200.json"), "utf8"), before);
    });

    it("по умолчанию — первый 2xx ответ из спецификации, состояние подменяет пример", async () => {
        const response = await fetch(`${baseUrl}/api/v1/items`, { method: "POST", body: "{}" });
        assert.equal(response.status, 201);
        assert.match(response.headers.get("set-cookie"), /^mock-session=[\da-f-]+/, "сессия отдаётся cookie");
        const json = await response.json();
        assert.match(json.item_id, /^[\da-f-]{36}$/);
        assert.equal(json.status, "draft", "initial состояния перекрывает enum");
        assert.equal(json.next_step, "first");
    });

    it("cookie хранит сессию: состояние и item_id у каждой сессии свои", async () => {
        const first = await fetch(`${baseUrl}/api/v1/items`, { method: "POST", body: "{}" });
        const firstCookie = first.headers.get("set-cookie").split(";")[0];
        const { item_id: firstId } = await first.json();

        const second = await fetch(`${baseUrl}/api/v1/items`, { method: "POST", body: "{}" });
        const { item_id: secondId } = await second.json();
        assert.notEqual(firstId, secondId, "у другой сессии другой item_id");

        const same = await fetch(`${baseUrl}/api/v1/items/${firstId}`, { headers: { Cookie: firstCookie } });
        assert.equal(same.status, 200, "item_id своей сессии проходит проверку пути");
        assert.equal((await same.json()).note, "polled", "set применён к состоянию сессии и подставлен в ответ");
    });

    it("path-параметр, связанный с состоянием, проверяется: чужой → 404 из спецификации", async () => {
        const created = await fetch(`${baseUrl}/api/v1/items`, { method: "POST", body: "{}" });
        const cookie = created.headers.get("set-cookie").split(";")[0];
        const response = await fetch(`${baseUrl}/api/v1/items/00000000-0000-4000-8000-000000000000`, { headers: { Cookie: cookie } });
        assert.equal(response.status, 404);
        assert.equal((await response.json()).message, "Не найдено");
    });

    it("set как массив применяется по очереди на каждый вызов, последний повторяется", async () => {
        const created = await fetch(`${baseUrl}/api/v1/items`, { method: "POST", body: "{}" });
        const Cookie = created.headers.get("set-cookie").split(";")[0];
        const { item_id } = await created.json();
        const headers = { Cookie };

        const first = await fetch(`${baseUrl}/api/v1/items/${item_id}/done`, { method: "PUT", headers });
        assert.equal(first.status, 204);
        assert.equal(await first.text(), "", "ответ без тела");

        const status = async () => (await (await fetch(`${baseUrl}/api/v1/items/${item_id}`, { headers })).json());
        assert.equal((await status()).next_step, "second");
        await fetch(`${baseUrl}/api/v1/items/${item_id}/done`, { method: "PUT", headers });
        const done = await status();
        assert.equal(done.status, "done");
        assert.equal(done.next_step, null);
        await fetch(`${baseUrl}/api/v1/items/${item_id}/done`, { method: "PUT", headers });
        assert.equal((await status()).status, "done", "последний шаг повторяется");
    });

    it("x-mock-status отдаёт описанный код; неописанный — 400 с пояснением; состояние не меняется", async () => {
        const created = await fetch(`${baseUrl}/api/v1/items`, { method: "POST", body: "{}" });
        const Cookie = created.headers.get("set-cookie").split(";")[0];
        const { item_id } = await created.json();

        const forced = await fetch(`${baseUrl}/api/v1/items`, { method: "POST", body: "{}", headers: { Cookie, "x-mock-status": "422" } });
        assert.equal(forced.status, 422);
        assert.equal((await forced.json()).message, "Не найдено", "фикстура 422 из спецификации");

        const unknown = await fetch(`${baseUrl}/api/v1/items/${item_id}/done`, { method: "PUT", headers: { Cookie, "x-mock-status": "418" } });
        assert.equal(unknown.status, 400);
        assert.match(await unknown.text(), /нет ответа 418 для операции doneItem/);

        const after = await fetch(`${baseUrl}/api/v1/items/${item_id}`, { headers: { Cookie } });
        assert.equal((await after.json()).status, "draft", "ошибочные ответы не переводят состояние");
    });

    it("text/plain отдаётся с исходным content-type", async () => {
        const health = await fetch(`${baseUrl}/healthcheck`);
        assert.equal(health.status, 200);
        assert.match(health.headers.get("content-type"), /^text\/plain/);
        assert.equal(await health.text(), "OK");
    });

    it("без sessionCookie состояние общее и экспортируется как state", async () => {
        const { mockDir: staticDir } = generate("spec-static");
        const module = await import(path.join(staticDir, "handlers.js"));
        assert.equal(typeof module.state, "object");
        assert.equal(module.getSession, undefined, "в общем режиме getSession не генерируется");
        assert.equal(module.state.status, "custom", "initial из конфига перекрывает enum");

        const staticServer = await startServer(staticDir);
        try {
            const response = await fetch(`${staticServer.baseUrl}/api/v1/items`, { method: "POST", body: "{}" });
            assert.equal(response.headers.get("set-cookie"), null, "cookie сессии не выставляется");
            assert.equal((await response.json()).status, "custom");
        } finally {
            staticServer.close();
        }
    });
});
