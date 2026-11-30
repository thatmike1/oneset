// the OpenAPI door: the HTTP door's catalog as an OpenAPI 3.1 document, per caller, and a
// document that a request built from it actually runs against
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { z } from "zod";
import { doors, openapi } from "../src/doors/index.ts";
import { ActionError, createRegistry, defineAction } from "../src/index.ts";
import { notesRegistry } from "./fixtures/notes.ts";
import { raw, type Served, serve } from "./helpers.ts";

describe("GET /api/openapi.json", () => {
  let app: Served;
  before(async () => {
    app = await serve(
      doors(notesRegistry(), {
        name: "notes",
        version: "2.1.0",
        when: "Use for the person's notes.",
        http: { list: (def) => def.name !== "note.fail" },
      }),
    );
  });
  after(() => app.close());

  test("is an OpenAPI 3.1 document of every action the http door lists", async () => {
    const res = await raw(app.port, { path: "/api/openapi.json" });
    assert.equal(res.status, 200);
    assert.match(String(res.headers["content-type"]), /^application\/json/);
    const doc = res.json();
    assert.equal(doc.openapi, "3.1.0");
    assert.deepEqual(doc.info, {
      title: "notes",
      version: "2.1.0",
      description: "Use for the person's notes.",
    });
    assert.deepEqual(doc.servers, [{ url: `http://127.0.0.1:${app.port}` }]);
    assert.deepEqual(Object.keys(doc.paths), [
      "/api/actions",
      "/api/actions/note.add",
      "/api/actions/note.list",
      "/api/actions/note.add_later",
      "/api/actions/note.count",
      "/api/actions/note.fail_later",
    ]);
    // no sign-in, no security scheme
    assert.equal(doc.security, undefined);
    assert.deepEqual(Object.keys(doc.components.schemas), [
      "Error",
      "note_add_input",
      "note_list_input",
      "note_add_later_input",
      "note_count_input",
      "note_fail_later_input",
    ]);
  });

  test("an action is a POST with its input schema as the body, in OpenAPI's own dialect", async () => {
    const doc = (await raw(app.port, { path: "/api/openapi.json" })).json();
    const add = doc.paths["/api/actions/note.add"].post;
    assert.equal(add.operationId, "note_add");
    assert.equal(add.summary, "Add a note");
    assert.deepEqual(add.tags, ["notes"]);
    assert.deepEqual(add.requestBody, {
      required: true,
      content: { "application/json": { schema: { $ref: "#/components/schemas/note_add_input" } } },
    });
    assert.deepEqual(doc.components.schemas.note_add_input, {
      type: "object",
      properties: { text: { type: "string", minLength: 1 } },
      required: ["text"],
    });
    assert.deepEqual(Object.keys(add.responses), ["200", "default"]);
    // an action that returns nothing answers {}, so the envelope's result is optional
    assert.deepEqual(add.responses["200"].content["application/json"].schema, {
      type: "object",
      properties: { result: {} },
    });
    assert.deepEqual(add.responses.default.content["application/json"].schema, {
      $ref: "#/components/schemas/Error",
    });
    // an input with no required field takes an empty body
    assert.equal(doc.paths["/api/actions/note.list"].post.requestBody.required, false);
  });

  test("a request built from the document runs the action", async () => {
    const doc = (await raw(app.port, { path: "/api/openapi.json" })).json();
    const [path] = Object.keys(doc.paths).filter((p) => doc.paths[p].post?.operationId === "note_add");
    const res = await fetch(`${doc.servers[0].url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "from the document" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { result: { id: 1, text: "from the document" } });
  });

  test("only GET; the guard answers first", async () => {
    const post = await raw(app.port, { method: "POST", path: "/api/openapi.json" });
    assert.equal(post.status, 405);
    const foreign = await raw(app.port, { path: "/api/openapi.json", headers: { host: "evil.example" } });
    assert.equal(foreign.status, 403);
  });
});

describe("the document follows the caller and the app", () => {
  const actions = [
    defineAction({
      name: "look.roll",
      area: "looks",
      summary: "Roll new looks",
      mutates: true,
      long: true,
      input: z.object({ count: z.number().int() }),
      run: async () => ["a"],
    }),
    defineAction({
      name: "secret.read",
      area: "admin",
      summary: "Read the secret",
      mutates: false,
      access: "admin",
      input: z.object({}),
      run: () => "s",
    }),
  ];
  type Who = { user: string; admin: boolean };
  const reg = createRegistry(actions, {
    allow(def, caller: Who) {
      if ((def as { access?: string }).access === "admin" && !caller.admin)
        throw new ActionError(403, "no", "no");
    },
  });
  let app: Served;
  before(async () => {
    app = await serve(
      doors(reg, {
        name: "looks",
        base: "/kit",
        caller: (req) => {
          const key = req.headers.authorization;
          if (!key) throw new ActionError(401, "sign_in", "send a key");
          return { user: "ada", admin: key === "Bearer admin" };
        },
      }),
    );
  });
  after(() => app.close());

  test("a signed-in app names a bearer key, and the caller resolver guards the document", async () => {
    const refused = await raw(app.port, { path: "/kit/api/openapi.json" });
    assert.equal(refused.status, 401);
    const doc = (
      await raw(app.port, { path: "/kit/api/openapi.json", headers: { authorization: "Bearer ada" } })
    ).json();
    assert.deepEqual(doc.security, [{ key: [] }]);
    assert.deepEqual(doc.components.securitySchemes, { key: { type: "http", scheme: "bearer" } });
    assert.deepEqual(doc.servers, [{ url: `http://127.0.0.1:${app.port}/kit` }]);
  });

  test("it lists only what this caller may run, and a long action answers 202 with a job", async () => {
    const ada = (
      await raw(app.port, { path: "/kit/api/openapi.json", headers: { authorization: "Bearer ada" } })
    ).json();
    assert.deepEqual(Object.keys(ada.paths), [
      "/api/actions",
      "/api/actions/look.roll",
      "/api/actions/job.get",
    ]);
    const roll = ada.paths["/api/actions/look.roll"].post;
    assert.deepEqual(Object.keys(roll.responses), ["202", "default"]);
    assert.match(roll.description, /^Long: answers 202 with a job/);
    assert.deepEqual(roll.responses["202"].content["application/json"].schema.properties.job, {
      $ref: "#/components/schemas/Job",
    });
    assert.deepEqual(Object.keys(ada.components.schemas), [
      "Error",
      "Job",
      "look_roll_input",
      "job_get_input",
    ]);
    const admin = (
      await raw(app.port, { path: "/kit/api/openapi.json", headers: { authorization: "Bearer admin" } })
    ).json();
    assert.ok(admin.paths["/api/actions/secret.read"]);
  });

  test("openapi() builds the same document from any door, for an app with its own routes", () => {
    const door = reg.door({ name: "api", draft: "draft-7" });
    const doc = openapi(door, { user: "ada", admin: true }, { title: "looks" });
    assert.equal(doc.servers, undefined);
    assert.deepEqual((doc.info as Record<string, unknown>).version, "1.0.0");
    const schemas = (doc.components as { schemas: Record<string, Record<string, unknown>> }).schemas;
    // a schema in another dialect keeps its $schema, so a reader knows which one it is
    assert.equal(schemas.secret_read_input?.$schema, "http://json-schema.org/draft-07/schema#");
  });
});

describe("the document stays valid for awkward inputs", () => {
  const Tree: z.ZodType<{ name: string; children: unknown[] }> = z.lazy(() =>
    z.object({ name: z.string(), children: z.array(Tree) }),
  );
  const reg = createRegistry([
    defineAction({
      name: "tree.add",
      area: "trees",
      summary: "Add a tree",
      mutates: true,
      input: z.object({ tree: Tree }),
      run: () => undefined,
    }),
    defineAction({
      name: "actions",
      area: "odd",
      summary: "An action whose tool name is the catalog's natural id",
      mutates: false,
      input: z.object({}),
      run: () => 1,
    }),
  ]);
  const doc = openapi(reg.door({ name: "http" }), undefined, { title: "trees" }) as {
    paths: Record<string, { get?: { operationId: string }; post?: { operationId: string } }>;
    components: { schemas: Record<string, unknown> };
  };

  test("a recursive input's local references point where the schema now sits", () => {
    const text = JSON.stringify(doc.components.schemas.tree_add_input);
    const refs = [...text.matchAll(/"\$ref":"([^"]+)"/g)].map((m) => m[1] ?? "");
    assert.ok(refs.length > 0, text);
    for (const ref of refs) assert.match(ref, /^#\/components\/schemas\/tree_add_input(\/|$)/);
    // and each one resolves inside the document
    for (const ref of refs) {
      let at: unknown = doc;
      for (const part of ref.slice(2).split("/"))
        at = (at as Record<string, unknown>)[part.replaceAll("~1", "/").replaceAll("~0", "~")];
      assert.ok(at && typeof at === "object", ref);
    }
  });

  test("operation ids are unique even when an action is named like the catalog", () => {
    const ids = Object.values(doc.paths)
      .flatMap((p) => [p.get?.operationId, p.post?.operationId])
      .filter(Boolean);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(doc.paths["/api/actions/actions"]?.post?.operationId, "actions");
    assert.equal(doc.paths["/api/actions"]?.get?.operationId, "actions_2");
  });
});
