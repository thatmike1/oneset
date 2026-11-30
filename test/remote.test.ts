// remote actions: one app's actions read from its catalog and mounted in another, the way a
// connector forwards them, without restating a schema
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { doors } from "../src/doors/index.ts";
import { ActionError, createRegistry, defineAction } from "../src/index.ts";
import { remoteActions } from "../src/remote.ts";
import { notesRegistry } from "./fixtures/notes.ts";
import { type Served, serve } from "./helpers.ts";

const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text ?? "";

describe("remoteActions from a notes app", () => {
  let far: Served;
  let near: Served;
  let nearReg: ReturnType<typeof createRegistry>;
  before(async () => {
    far = await serve(doors(notesRegistry(), { name: "notes", quiet: true }));
    const defs = await remoteActions({
      url: `${far.url}/`,
      only: ["note.add", "note.list", "note.fail"],
      rename: (name) => `far.${name}`,
    });
    nearReg = createRegistry(defs);
    near = await serve(doors(nearReg, { name: "connector", quiet: true }));
  });
  after(async () => {
    await near.close();
    await far.close();
  });

  test("takes the names asked for, renamed, with the far side's summary, area, mutates and schema", async () => {
    const far_ = ((await (await fetch(`${far.url}/api/actions`)).json()) as { actions: any[] }).actions;
    const near_ = ((await (await fetch(`${near.url}/api/actions`)).json()) as { actions: any[] }).actions;
    assert.deepEqual(
      near_.map((a: { name: string }) => a.name),
      ["far.note.add", "far.note.list", "far.note.fail"],
    );
    const farAdd = far_.find((a: { name: string }) => a.name === "note.add");
    const nearAdd = near_[0];
    assert.equal(nearAdd.summary, farAdd.summary);
    assert.equal(nearAdd.area, "notes");
    assert.equal(nearAdd.mutates, true);
    assert.equal(near_[1].mutates, false);
    // the schema as the far side wrote it, not a loose object
    assert.deepEqual(nearAdd.inputSchema, farAdd.inputSchema);
  });

  test("runs through the far side, from app code and through the near side's MCP door", async () => {
    assert.deepEqual(await nearReg.run("far.note.add", { text: "milk" }, undefined), { id: 1, text: "milk" });
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${near.url}/mcp`)));
    try {
      const { tools } = await client.listTools();
      const add = tools.find((t) => t.name === "far_note_add");
      assert.deepEqual(add?.inputSchema.required, ["text"]);
      assert.equal(
        (add?.inputSchema.properties as Record<string, { minLength?: number }> | undefined)?.text?.minLength,
        1,
      );
      const out = await client.callTool({ name: "far_note_add", arguments: { text: "eggs" } });
      assert.deepEqual(JSON.parse(textOf(out)), { id: 2, text: "eggs" });
      const list = await client.callTool({ name: "far_note_list", arguments: {} });
      assert.deepEqual(JSON.parse(textOf(list)), [
        { id: 1, text: "milk" },
        { id: 2, text: "eggs" },
      ]);
    } finally {
      await client.close();
    }
  });

  test("the far side's refusals come back as it sent them; its 500 stays opaque", async () => {
    await assert.rejects(
      () => Promise.resolve(nearReg.run("far.note.add", { text: "" }, undefined)),
      (err: unknown) => {
        assert.ok(err instanceof ActionError);
        assert.equal(err.status, 400);
        assert.equal(err.code, "invalid_input");
        assert.match(err.message, /^text: /);
        assert.ok(Array.isArray(err.issues));
        return true;
      },
    );
    await assert.rejects(
      () => Promise.resolve(nearReg.run("far.note.fail", {}, undefined)),
      (err: unknown) => err instanceof ActionError && err.status === 500 && err.code === "internal",
    );
  });

  test("a mutating run there is a change here", async () => {
    const heard: unknown[] = [];
    const off = nearReg.onChange((c) => heard.push(c));
    await nearReg.run("far.note.add", { text: "bread" }, undefined);
    off();
    assert.deepEqual(heard, [{ action: "far.note.add", door: "direct" }]);
  });
});

describe("remoteActions details", () => {
  test("headers go on the catalog read and every run; a function gets the run's context", async () => {
    const seen: (string | undefined)[] = [];
    const far = await serve(
      doors(notesRegistry(), {
        name: "notes",
        quiet: true,
        caller: (req) => {
          const key = req.headers.authorization;
          seen.push(key);
          if (key !== "Bearer far-key" && key !== "Bearer ada")
            throw new ActionError(401, "sign_in", "send a key");
          return key;
        },
      }),
    );
    try {
      await assert.rejects(() => remoteActions({ url: far.url }), /answered 401 sign_in: send a key/);
      const defs = await remoteActions({
        url: far.url,
        headers: (ctx) => ({ authorization: `Bearer ${ctx ?? "far-key"}` }),
      });
      const reg = createRegistry(defs);
      await reg.run("note.add", { text: "x" }, "ada");
      assert.deepEqual(seen.slice(-2), ["Bearer far-key", "Bearer ada"]);
    } finally {
      await far.close();
    }
  });

  test("a long action there is long here, and its job is waited for", async () => {
    const far = await serve(
      doors(
        createRegistry([
          defineAction({
            name: "look.roll",
            area: "looks",
            summary: "Roll looks",
            mutates: true,
            long: true,
            input: z.object({ for: z.string(), fail: z.boolean().optional() }),
            run: async (input) => {
              await new Promise((resolve) => setTimeout(resolve, 20));
              if (input.fail) throw new ActionError(422, "no_chart", "no chart");
              return { looks: 6, for: input.for };
            },
          }),
        ]),
        { name: "looks", quiet: true },
      ),
    );
    try {
      const defs = await remoteActions({ url: far.url, area: "far looks" });
      // the far side's own job reader is not taken as an action
      assert.deepEqual(
        defs.map((d) => [d.name, d.long, d.area]),
        [["look.roll", true, "far looks"]],
      );
      const reg = createRegistry(defs);
      assert.deepEqual(await reg.run("look.roll", { for: "ada" }, undefined), { looks: 6, for: "ada" });
      await assert.rejects(
        () => Promise.resolve(reg.run("look.roll", { for: "ada", fail: true }, undefined)),
        (err: unknown) => err instanceof ActionError && err.status === 422 && err.code === "no_chart",
      );
      // through a door here it starts a job of its own, read with this side's job.get
      const near = await serve(doors(reg, { name: "near", quiet: true }));
      try {
        const start = await fetch(`${near.url}/api/actions/look.roll`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ for: "bo" }),
        });
        assert.equal(start.status, 202);
        const { job } = (await start.json()) as { job: { id: string } };
        const read = await fetch(`${near.url}/api/actions/job.get`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: job.id }),
        });
        assert.deepEqual(((await read.json()) as { result: { result: unknown } }).result.result, {
          looks: 6,
          for: "bo",
        });
      } finally {
        await near.close();
      }
    } finally {
      await far.close();
    }
  });

  test("only names an action the far side does not list: it throws at once", async () => {
    const far = await serve(doors(notesRegistry(), { name: "notes", quiet: true }));
    try {
      await assert.rejects(
        () => remoteActions({ url: far.url, only: ["note.nope"] }),
        /lists no action note\.nope/,
      );
    } finally {
      await far.close();
    }
  });

  test("an app that is down: the catalog read throws, and a run is a 502", async () => {
    const far = await serve(doors(notesRegistry(), { name: "notes", quiet: true }));
    const url = far.url;
    const defs = await remoteActions({ url });
    await far.close();
    await assert.rejects(() => remoteActions({ url }), /cannot read the actions at/);
    await assert.rejects(
      () => Promise.resolve(createRegistry(defs).run("note.list", {}, undefined)),
      (err: unknown) => err instanceof ActionError && err.status === 502 && err.code === "remote_unreachable",
    );
  });

  test("a page that is not a catalog is refused", async () => {
    const other = await serve(async (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end('{"hello":1}');
      return true;
    });
    try {
      await assert.rejects(() => remoteActions({ url: other.url }), /is not an action catalog/);
    } finally {
      await other.close();
    }
  });
});

describe("remoteActions limits", () => {
  test("a job that never finishes there fails here at the job deadline with 504 remote_timeout", async () => {
    const far = await serve(
      doors(
        createRegistry([
          defineAction({
            name: "look.roll",
            area: "looks",
            summary: "Never finishes",
            mutates: true,
            long: true,
            input: z.object({}),
            run: () => new Promise(() => {}),
          }),
        ]),
        { name: "looks", quiet: true },
      ),
    );
    try {
      const reg = createRegistry(await remoteActions({ url: far.url, timeouts: { jobMs: 1500 } }));
      const started = Date.now();
      await assert.rejects(
        () => Promise.resolve(reg.run("look.roll", {}, undefined)),
        (err: unknown) => err instanceof ActionError && err.status === 504 && err.code === "remote_timeout",
      );
      assert.ok(Date.now() - started < 5000);
    } finally {
      await far.close();
    }
  });

  test("a request that hangs fails at the request deadline", async () => {
    let hang = false;
    const far = await serve(async (req, res) => {
      if (hang) return true;
      const handle = doors(notesRegistry(), { name: "notes", quiet: true });
      return handle(req, res);
    });
    try {
      const reg = createRegistry(await remoteActions({ url: far.url, timeouts: { requestMs: 300 } }));
      hang = true;
      await assert.rejects(
        () => Promise.resolve(reg.run("note.list", {}, undefined)),
        (err: unknown) => err instanceof ActionError && err.status === 504 && err.code === "remote_timeout",
      );
    } finally {
      await far.close();
    }
  });

  test("a redirect is refused, so a key in the headers never follows it", async () => {
    let redirect = false;
    const seenElsewhere: (string | undefined)[] = [];
    const elsewhere = await serve(async (req, res) => {
      seenElsewhere.push(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" }).end('{"result":1}');
      return true;
    });
    const handle = doors(notesRegistry(), { name: "notes", quiet: true });
    const far = await serve(async (req, res) => {
      if (!redirect) return handle(req, res);
      res.writeHead(307, { location: `${elsewhere.url}/api/actions/note.list` }).end();
      return true;
    });
    try {
      const reg = createRegistry(
        await remoteActions({ url: far.url, headers: { authorization: "Bearer k" } }),
      );
      redirect = true;
      await assert.rejects(
        () => Promise.resolve(reg.run("note.list", {}, undefined)),
        (err: unknown) => err instanceof ActionError && err.status === 502 && /redirect/.test(err.message),
      );
      assert.deepEqual(seenElsewhere, []);
    } finally {
      await far.close();
      await elsewhere.close();
    }
  });

  test("an app's own job.get is taken; the kit's job reader is not", async () => {
    const far = await serve(
      doors(
        createRegistry([
          defineAction({
            name: "job.get",
            area: "jobs",
            summary: "The app's own job reader",
            mutates: false,
            input: z.object({ id: z.string() }),
            run: ({ id }) => ({ id, mine: true }),
          }),
        ]),
        { name: "jobs", quiet: true },
      ),
    );
    try {
      const defs = await remoteActions({ url: far.url, only: ["job.get"] });
      assert.deepEqual(
        defs.map((d) => d.name),
        ["job.get"],
      );
      assert.deepEqual(await createRegistry(defs).run("job.get", { id: "x" }, undefined), {
        id: "x",
        mine: true,
      });
    } finally {
      await far.close();
    }
  });

  test("a headers function that refuses the caller keeps its own error", async () => {
    const far = await serve(doors(notesRegistry(), { name: "notes", quiet: true }));
    try {
      const defs = await remoteActions({
        url: far.url,
        headers: (ctx) => {
          if (ctx === "stranger") throw new ActionError(401, "sign_in", "who are you");
          return {};
        },
      });
      await assert.rejects(
        () => Promise.resolve(createRegistry(defs).run("note.list", {}, "stranger")),
        (err: unknown) => err instanceof ActionError && err.status === 401 && err.code === "sign_in",
      );
    } finally {
      await far.close();
    }
  });
});
