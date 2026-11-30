// what the mount claims: handle.paths lists every path it answers, and without a base it says
// so once at startup, so an app with its own router is not surprised by /setup answering
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { doors, type Handler } from "../src/doors/index.ts";
import { notesRegistry } from "./fixtures/notes.ts";
import { raw, serve } from "./helpers.ts";

/** what console.warn printed while fn ran, past the suite's own filter */
function printed(fn: () => void): string[] {
  const lines: string[] = [];
  const before = console.warn;
  console.warn = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    fn();
  } finally {
    console.warn = before;
  }
  return lines;
}

const ROOT_PATHS = [
  "/api/actions",
  "/api/actions/<name>",
  "/api/actions/stream",
  "/api/openapi.json",
  "/mcp",
  "/cli/notes.mjs",
  "/skill/SKILL.md",
  "/actions.js",
  "/setup",
];

describe("the paths the mount claims", () => {
  test("handle.paths lists them, base included", () => {
    assert.deepEqual(doors(notesRegistry(), { name: "notes", quiet: true }).paths, ROOT_PATHS);
    assert.deepEqual(
      doors(notesRegistry(), { name: "notes", base: "/kit" }).paths,
      ROOT_PATHS.map((p) => `/kit${p}`),
    );
  });

  test("without a base it says once which root paths it answers and how to move them", () => {
    const lines = printed(() => doors(notesRegistry(), { name: "notes" }));
    assert.equal(lines.length, 1);
    assert.match(
      lines[0] ?? "",
      /^oneset: notes answers \/api\/actions, .*\/setup before the app's own routes/,
    );
    assert.match(lines[0] ?? "", /base/);
  });

  test("with a base, or quiet, it says nothing", () => {
    assert.deepEqual(
      printed(() => doors(notesRegistry(), { name: "notes", base: "/kit" })),
      [],
    );
    assert.deepEqual(
      printed(() => doors(notesRegistry(), { name: "notes", quiet: true })),
      [],
    );
  });

  test("every listed path is answered by the mount, and a path beside them falls through", async () => {
    const app = await serve(doors(notesRegistry(), { name: "notes", quiet: true }));
    try {
      // the stream never ends, so it is read with fetch and closed once it answers
      const stream = await fetch(`${app.url}/api/actions/stream`);
      assert.match(String(stream.headers.get("content-type")), /^text\/event-stream/);
      await stream.body?.cancel();
      for (const path of ROOT_PATHS.filter((p) => p !== "/api/actions/stream")) {
        const concrete = path.replace("<name>", "note.list");
        const method = concrete === "/mcp" || concrete === "/api/actions/note.list" ? "POST" : "GET";
        const res = await raw(app.port, {
          method,
          path: concrete,
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          ...(method === "POST"
            ? { body: concrete === "/mcp" ? '{"jsonrpc":"2.0","id":1,"method":"ping"}' : "{}" }
            : {}),
        });
        assert.notEqual(res.text, "app", `${path} fell through to the app`);
      }
      const beside = await raw(app.port, { path: "/setup/more" });
      assert.equal(beside.text, "app");
    } finally {
      await app.close();
    }
  });
});

// compile-time only: an app's own mount still fits Handler, which has no paths to provide
export const ownMount: Handler = async () => false;
