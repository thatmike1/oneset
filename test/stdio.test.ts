// the MCP door over stdio: the official SDK client starting the app's own process, and raw lines
// fed to it in process for what a well-behaved client never sends
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import { stdio } from "../src/doors/index.ts";
import { createRegistry, defineAction, kit, type Registry } from "../src/index.ts";
import { notesRegistry } from "./fixtures/notes.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/stdio-notes.ts", import.meta.url));
const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text ?? "";

describe("stdio through the official SDK client", () => {
  let client: Client;
  before(async () => {
    client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--no-warnings", FIXTURE],
        stderr: "pipe",
      }),
    );
  });
  after(() => client.close());

  test("initialize gives the app's name, version and instructions", () => {
    assert.deepEqual(client.getServerVersion(), { name: "notes", version: "3.0.0" });
    assert.equal(client.getInstructions(), "Notes: add with note_add, read with note_list.");
    assert.deepEqual(client.getServerCapabilities(), { tools: {} });
  });

  test("lists the tools this caller may run, with draft-7 schemas", async () => {
    const { tools } = await client.listTools();
    // note_fail is the admin's, and the fixture runs as ada
    assert.deepEqual(
      tools.map((t) => t.name),
      ["note_add", "note_list", "note_add_later", "note_count", "note_fail_later"],
    );
    assert.equal(tools[0]?.inputSchema.$schema, "http://json-schema.org/draft-07/schema#");
  });

  test("calls tools as the caller fixed at start; refusals are tool errors", async () => {
    const added = await client.callTool({ name: "note_add_later", arguments: { text: "milk" } });
    assert.deepEqual(JSON.parse(textOf(added)), { id: 1, text: "milk" });
    const bad = await client.callTool({ name: "note_add", arguments: { text: "" } });
    assert.equal(bad.isError, true);
    assert.match(textOf(bad), /^invalid_input: text: /);
    // the fixture's caller is ada, and only an admin may run note.fail
    const refused = await client.callTool({ name: "note_fail", arguments: {} });
    assert.equal(refused.isError, true);
    assert.equal(textOf(refused), "admin_only: only an admin may fail on purpose");
    const unknown = await client.callTool({ name: "note_nope", arguments: {} });
    assert.equal(textOf(unknown), "unknown_action: no action named note_nope");
  });
});

/** a stdio server on in-memory streams, and the lines it writes back */
function wired(reg: Registry = notesRegistry() as Registry) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: unknown[] = [];
  let buf = "";
  const waiters: (() => void)[] = [];
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let at = buf.indexOf("\n");
    while (at >= 0) {
      lines.push(JSON.parse(buf.slice(0, at)));
      buf = buf.slice(at + 1);
      at = buf.indexOf("\n");
    }
    for (const w of waiters.splice(0)) w();
  });
  const server = stdio(reg, { name: "notes", input, output });
  return {
    server,
    lines,
    send: (text: string) => input.write(`${text}\n`),
    end: () => input.end(),
    /** waits until n lines have come back */
    async upTo(n: number) {
      while (lines.length < n) await new Promise<void>((resolve) => waiters.push(resolve));
      return lines;
    },
  };
}

describe("stdio fed raw lines", () => {
  test("bad JSON, a batch and a non-message each get an error with no id, and the server goes on", async () => {
    const io = wired();
    io.send("{not json");
    io.send('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
    io.send('{"jsonrpc":"1.0","id":1,"method":"ping"}');
    io.send("");
    io.send('{"jsonrpc":"2.0","id":"p","method":"ping"}');
    const lines = await io.upTo(4);
    assert.deepEqual(lines, [
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: Invalid JSON" } },
      {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32600,
          message: "Invalid Request: batches are not supported, send one message per line",
        },
      },
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid Request: not a JSON-RPC 2.0 message" },
      },
      { jsonrpc: "2.0", id: "p", result: {} },
    ]);
    io.end();
    await io.server.closed;
  });

  test("notifications and client responses get no answer; unknown methods a -32601", async () => {
    const io = wired();
    io.send('{"jsonrpc":"2.0","method":"notifications/initialized"}');
    io.send('{"jsonrpc":"2.0","id":9,"result":{}}');
    io.send('{"jsonrpc":"2.0","id":2,"method":"resources/list"}');
    const lines = await io.upTo(1);
    assert.deepEqual(lines, [
      { jsonrpc: "2.0", id: 2, error: { code: -32601, message: "Method not found: resources/list" } },
    ]);
    io.end();
    await io.server.closed;
    assert.equal(io.lines.length, 1);
  });

  test("answers out of order as requests finish, and a cancelled one never answers", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reg = createRegistry([
      defineAction({
        name: "slow.read",
        area: "slow",
        summary: "Waits for the test",
        mutates: false,
        input: z.object({}),
        run: async () => {
          await gate;
          return "slow";
        },
      }),
      defineAction({
        name: "quick.read",
        area: "slow",
        summary: "Answers at once",
        mutates: false,
        input: z.object({}),
        run: () => "quick",
      }),
    ]);
    const io = wired(reg as Registry);
    const call = (id: number, name: string) =>
      io.send(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: {} } }));
    call(1, "slow_read");
    call(2, "slow_read");
    call(3, "quick_read");
    await io.upTo(1);
    assert.equal((io.lines[0] as { id: number }).id, 3);
    io.send(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }));
    release();
    await io.upTo(2);
    io.end();
    await io.server.closed;
    assert.deepEqual(
      io.lines.map((l) => (l as { id: number }).id),
      [3, 2],
    );
  });

  test("the input ending settles closed once running requests are answered", async () => {
    const io = wired();
    io.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "note_count", arguments: {} },
      }),
    );
    io.end();
    await io.server.closed;
    assert.deepEqual(io.lines, [
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "0" }] } },
    ]);
  });
});

// compile-time only, checked by the typecheck: stdio runs as one caller fixed at start, so a
// registry with a typed caller must name one, of its type; an untyped one may leave it out
export function typedCallers() {
  const typed = kit<{ user: string }>().createRegistry([]);
  stdio(typed, { name: "notes", caller: { user: "ada" } });
  // @ts-expect-error a registry with a typed caller needs one for stdio
  stdio(typed, { name: "notes" });
  // @ts-expect-error and of the registry's caller type
  stdio(typed, { name: "notes", caller: "ada" });
  stdio(notesRegistry(), { name: "notes" });
}

describe("stdio shutdown", () => {
  /** a registry whose one tool runs the test's hook */
  function hooked(hook: () => unknown) {
    return createRegistry([
      defineAction({
        name: "hook.run",
        area: "hook",
        summary: "Runs the test's hook",
        mutates: false,
        input: z.object({}),
        run: () => hook(),
      }),
    ]) as Registry;
  }
  const call = (id: number) =>
    `${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "hook_run", arguments: {} } })}\n`;

  test("after close() nothing more starts, even a request already read in the same chunk", async () => {
    let runs = 0;
    let server: ReturnType<typeof stdio> | undefined;
    const input = new PassThrough();
    const output = new PassThrough();
    const written: string[] = [];
    output.on("data", (d: Buffer) => written.push(d.toString()));
    server = stdio(
      hooked(() => {
        runs++;
        server?.close();
        return "ran";
      }),
      { name: "hook", input, output },
    );
    input.write(call(1) + call(2));
    await server.closed;
    assert.equal(runs, 1);
    assert.deepEqual(written, []);
  });

  test("close() settles closed at once, without waiting for a handler that never finishes", async () => {
    const input = new PassThrough();
    const server = stdio(
      hooked(() => new Promise(() => {})),
      { name: "hook", input, output: new PassThrough() },
    );
    input.write(call(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    server.close();
    const settled = await Promise.race([
      server.closed.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 500)),
    ]);
    assert.equal(settled, true);
  });

  test("a broken output pipe ends the transport instead of the process", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const logged: unknown[] = [];
    const before = console.error;
    console.error = (...args: unknown[]) => void logged.push(args[0]);
    try {
      const server = stdio(
        hooked(() => "ran"),
        { name: "hook", input, output },
      );
      output.destroy(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      await server.closed;
      input.write(call(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      console.error = before;
    }
    assert.match(String(logged[0]), /stdio MCP transport broke/);
  });
});
