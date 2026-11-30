// the guard: always on, with or without a caller. Foreign Host and Origin refused, JSON bodies
// only, bodies capped; no Origin passes; hosts and origins widen it; a deployed app with no
// sign-in does not start
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { doors, mcp } from "../src/doors/index.ts";
import { notesRegistry } from "./fixtures/notes.ts";
import { raw, type Served, serve } from "./helpers.ts";

const setups = [
  { label: "without a caller", caller: undefined },
  { label: "with a caller", caller: true },
] as const;

for (const setup of setups) {
  describe(`the guard ${setup.label}`, () => {
    let app: Served;
    let callerCalls = 0;
    before(async () => {
      callerCalls = 0;
      app = await serve(
        doors(notesRegistry(), {
          name: "notes",
          maxBody: 2048,
          ...(setup.caller
            ? {
                caller: () => {
                  callerCalls++;
                  return { user: "ada" };
                },
              }
            : {}),
        }),
      );
    });
    after(() => app.close());

    const post = (headers: Record<string, string>, body = '{"text":"x"}') =>
      raw(app.port, {
        method: "POST",
        path: "/api/actions/note.add",
        headers: { "content-type": "application/json", ...headers },
        body,
      });

    test("a request with no Origin passes, as agents and CLIs send none", async () => {
      const res = await post({});
      assert.equal(res.status, 200);
    });

    test("the loopback names on the listening port pass", async () => {
      for (const host of [`localhost:${app.port}`, `127.0.0.1:${app.port}`, `[::1]:${app.port}`]) {
        const res = await raw(app.port, { path: "/api/actions", headers: { host } });
        assert.equal(res.status, 200, host);
      }
    });

    test("a same-origin page passes", async () => {
      const res = await post({ origin: `http://localhost:${app.port}` });
      assert.equal(res.status, 200);
    });

    test("a foreign Host is refused, reads included", async () => {
      const before = callerCalls;
      for (const host of [
        "evil.example",
        `localhost:${app.port + 1}`,
        `attacker.localhost.evil:${app.port}`,
      ]) {
        const read = await raw(app.port, { path: "/api/actions", headers: { host } });
        assert.equal(read.status, 403, host);
        assert.equal(read.json().error.code, "foreign_host");
        const write = await post({ host });
        assert.equal(write.status, 403);
      }
      assert.equal(callerCalls, before, "the caller is never resolved for a refused request");
    });

    test("a foreign Origin is refused, reads included", async () => {
      for (const origin of ["https://evil.example", `http://localhost:${app.port + 1}`, "null"]) {
        const write = await post({ origin });
        assert.equal(write.status, 403, origin);
        assert.equal(write.json().error.code, "foreign_origin");
        const read = await raw(app.port, { path: "/api/actions", headers: { origin } });
        assert.equal(read.status, 403);
      }
    });

    // only a serialized origin passes: scheme, host and port, nothing else. The host alone of
    // a URL with credentials or a path is a loopback name, which used to be enough
    test("an Origin that is a URL but not an origin is refused", async () => {
      const port = app.port;
      for (const origin of [
        `http://evil@localhost:${port}`,
        `http://user:pw@localhost:${port}`,
        `http://localhost:${port}/not-an-origin`,
        `http://localhost:${port}/`,
        `http://localhost:${port}?x`,
        `http://localhost:${port}#x`,
        `http://localhost:${port}\\x`,
        `http://localhost:${port}:`,
        `http://loc%61lhost:${port}`,
        `http://[0:0:0:0:0:0:0:1]:${port}`,
        `ftp://localhost:${port}`,
      ]) {
        const write = await post({ origin });
        assert.equal(write.status, 403, origin);
        assert.equal(write.json().error.code, "foreign_origin");
      }
      for (const origin of [`HTTP://LOCALHOST:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]) {
        const res = await raw(app.port, { path: "/api/actions", headers: { origin } });
        assert.equal(res.status, 200, origin);
      }
    });

    test("a body that is not JSON is refused", async () => {
      for (const type of [
        "text/plain",
        "application/x-www-form-urlencoded",
        "multipart/form-data; boundary=x",
      ]) {
        const res = await post({ "content-type": type });
        assert.equal(res.status, 415, type);
        assert.equal(res.json().error.code, "json_only");
      }
      const none = await raw(app.port, {
        method: "POST",
        path: "/api/actions/note.add",
        body: '{"text":"x"}',
      });
      assert.equal(none.status, 415);
      const charset = await post({ "content-type": "application/json; charset=utf-8" });
      assert.equal(charset.status, 200);
    });

    test("a body that does not parse is a 400", async () => {
      const res = await post({}, "{nope");
      assert.equal(res.status, 400);
      assert.equal(res.json().error.code, "bad_json");
    });

    test("an oversized body is refused, with or without a content-length", async () => {
      const big = JSON.stringify({ text: "x".repeat(4000) });
      const declared = await post({}, big);
      assert.equal(declared.status, 413);
      assert.equal(declared.json().error.code, "too_large");
      const streamed = await raw(app.port, {
        method: "POST",
        path: "/api/actions/note.add",
        headers: { "content-type": "application/json" },
        body: big,
        chunked: true,
      });
      assert.equal(streamed.status, 413);
    });
  });
}

describe("hosts and origins options", () => {
  let app: Served;
  before(async () => {
    app = await serve(
      doors(notesRegistry(), {
        name: "notes",
        hosts: ["notes.example.com"],
        origins: ["https://chatgpt.com"],
        caller: () => ({ user: "ada" }),
      }),
    );
  });
  after(() => app.close());

  test("hosts widens the Host check and the same-origin check with it", async () => {
    const res = await raw(app.port, {
      path: "/api/actions",
      headers: { host: "notes.example.com", origin: "https://notes.example.com" },
    });
    assert.equal(res.status, 200);
    for (const origin of ["https://notes.example.com:443", "http://notes.example.com"]) {
      const same = await raw(app.port, {
        path: "/api/actions",
        headers: { host: "notes.example.com", origin },
      });
      assert.equal(same.status, 200, origin);
    }
    for (const origin of ["https://ada@notes.example.com", "https://notes.example.com/app"]) {
      const odd = await raw(app.port, {
        path: "/api/actions",
        headers: { host: "notes.example.com", origin },
      });
      assert.equal(odd.status, 403, origin);
    }
    const local = await raw(app.port, { path: "/api/actions" });
    assert.equal(local.status, 200, "loopback still passes");
    const other = await raw(app.port, { path: "/api/actions", headers: { host: "other.example.com" } });
    assert.equal(other.status, 403);
  });

  test("origins lets a connector that sends an Origin through", async () => {
    const res = await raw(app.port, { path: "/api/actions", headers: { origin: "https://chatgpt.com" } });
    assert.equal(res.status, 200);
    const other = await raw(app.port, { path: "/api/actions", headers: { origin: "https://claude.ai" } });
    assert.equal(other.status, 403);
  });
});

describe("a deployed app with no sign-in", () => {
  test("doors() throws for a non-loopback host with no caller", () => {
    assert.throws(() => doors(notesRegistry(), { name: "notes", hosts: ["notes.example.com"] }), /caller/);
  });

  test("loopback hosts, a caller, or the deliberate override let it start", () => {
    assert.doesNotThrow(() =>
      doors(notesRegistry(), { name: "notes", hosts: ["localhost:8080", "127.0.0.1"] }),
    );
    assert.doesNotThrow(() =>
      doors(notesRegistry(), { name: "notes", hosts: ["notes.example.com"], caller: () => ({}) }),
    );
    assert.doesNotThrow(() =>
      doors(notesRegistry(), { name: "notes", hosts: ["notes.example.com"], openWithoutSignIn: true }),
    );
  });
});

describe("a public url", () => {
  test("counts as a deployed host: no caller means no start", () => {
    assert.throws(
      () => doors(notesRegistry(), { name: "notes", url: "https://notes.example.com" }),
      /caller/,
    );
    assert.doesNotThrow(() => doors(notesRegistry(), { name: "notes", url: "http://127.0.0.1:1355" }));
    assert.throws(() => doors(notesRegistry(), { name: "notes", url: "not a url" }), /url/);
  });

  test("widens the accepted hosts and origins to its own, with no hosts option", async () => {
    const app = await serve(
      doors(notesRegistry(), { name: "notes", url: "https://notes.example.com/", caller: () => ({}) }),
    );
    try {
      const host = await raw(app.port, { path: "/api/actions", headers: { host: "notes.example.com" } });
      assert.equal(host.status, 200);
      const origin = await raw(app.port, {
        path: "/api/actions",
        headers: { origin: "https://notes.example.com" },
      });
      assert.equal(origin.status, 200);
      const mcp = await raw(app.port, {
        method: "POST",
        path: "/mcp",
        headers: {
          host: "notes.example.com",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(mcp.status, 200);
      const other = await raw(app.port, { path: "/api/actions", headers: { host: "other.example.com" } });
      assert.equal(other.status, 403);
    } finally {
      await app.close();
    }
  });
});

describe("the server's own bound address", () => {
  // all of 127/8 answers on Linux, and only 127.0.0.1 is one of the guard's loopback names, so a
  // server bound to 127.0.0.2 stands in for one bound to a docker bridge such as 172.18.0.1
  const BOUND = "127.0.0.2";
  const ask = (port: number, host: string, extra: { origin?: string; connect?: string } = {}) =>
    raw(port, {
      path: "/api/actions",
      connect: extra.connect ?? BOUND,
      headers: { host, ...(extra.origin ? { origin: extra.origin } : {}) },
    });

  test("with no caller and no override it stays refused, and the message says why", async () => {
    const app = await serve(doors(notesRegistry(), { name: "notes" }), BOUND);
    try {
      const res = await ask(app.port, `${BOUND}:${app.port}`);
      assert.equal(res.status, 403);
      assert.equal(res.json().error.code, "foreign_host");
      assert.match(
        res.json().error.message,
        /this server's own address.*`caller`.*`openWithoutSignIn`.*`hosts`/,
      );
      const mcp = await raw(app.port, {
        method: "POST",
        path: "/mcp",
        connect: BOUND,
        headers: {
          host: `${BOUND}:${app.port}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      assert.equal(mcp.status, 403);
      assert.match(mcp.json().error.message, /own address/);
    } finally {
      await app.close();
    }
  });

  test("another foreign host's message points at hosts instead", async () => {
    const app = await serve(doors(notesRegistry(), { name: "notes" }), BOUND);
    try {
      const res = await ask(app.port, "notes.example.com");
      assert.equal(res.status, 403);
      assert.match(res.json().error.message, /list it in `hosts`/);
      assert.doesNotMatch(res.json().error.message, /own address/);
    } finally {
      await app.close();
    }
  });

  for (const [label, options] of [
    ["a caller", { caller: () => ({ user: "ada" }) }],
    ["openWithoutSignIn", { openWithoutSignIn: true }],
  ] as const) {
    test(`with ${label} it passes as a Host, and as a page's Origin, on every door`, async () => {
      const app = await serve(doors(notesRegistry(), { name: "notes", ...options }), BOUND);
      try {
        const own = `${BOUND}:${app.port}`;
        assert.equal((await ask(app.port, own)).status, 200);
        assert.equal((await ask(app.port, own, { origin: `http://${own}` })).status, 200);
        const mcp = await raw(app.port, {
          method: "POST",
          path: "/mcp",
          connect: BOUND,
          headers: {
            host: own,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        assert.equal(mcp.status, 200);
        // only the address the request came in on: a neighbour, or another port, is still foreign
        assert.equal((await ask(app.port, `127.0.0.3:${app.port}`)).status, 403);
        assert.equal((await ask(app.port, `${BOUND}:${app.port + 1}`)).status, 403);
        assert.equal((await ask(app.port, own, { origin: "http://127.0.0.3" })).status, 403);
      } finally {
        await app.close();
      }
    });
  }

  test("on a dual-stack socket an IPv4 client's mapped address counts as its plain one", async () => {
    const app = await serve(doors(notesRegistry(), { name: "notes", caller: () => ({}) }), "::");
    try {
      assert.equal((await ask(app.port, `${BOUND}:${app.port}`)).status, 200);
    } finally {
      await app.close();
    }
  });

  test("the same address in another spelling is the same address; anything that is not a host is not", async () => {
    const app = await serve(doors(notesRegistry(), { name: "notes", caller: () => ({}) }), "::");
    try {
      // IPv4-mapped IPv6 in hex, as a client connecting over IPv6 may write it
      assert.equal((await ask(app.port, `[::ffff:7f00:2]:${app.port}`)).status, 200);
      assert.equal((await ask(app.port, `[::FFFF:127.0.0.2]:${app.port}`)).status, 200);
      for (const host of [
        `evil.example@${BOUND}:${app.port}`,
        `${BOUND}:${app.port}/x`,
        `${BOUND} :${app.port}`,
      ]) {
        assert.equal((await ask(app.port, host)).status, 403, host);
      }
    } finally {
      await app.close();
    }
  });

  test("a page's Origin counts its scheme's default port, which must be the server's", async () => {
    const app = await serve(doors(notesRegistry(), { name: "notes", caller: () => ({}) }), BOUND);
    try {
      const own = `${BOUND}:${app.port}`;
      assert.equal((await ask(app.port, own, { origin: `https://${own}` })).status, 200);
      // no port in the Origin means 80 or 443, and this server is on neither
      assert.equal((await ask(app.port, own, { origin: `http://${BOUND}` })).status, 403);
      assert.equal((await ask(app.port, own, { origin: `https://${BOUND}` })).status, 403);
    } finally {
      await app.close();
    }
  });

  test("boundAddress: false keeps it closed even with a caller", async () => {
    const app = await serve(
      doors(notesRegistry(), { name: "notes", caller: () => ({}), boundAddress: false }),
      BOUND,
    );
    try {
      assert.equal((await ask(app.port, `${BOUND}:${app.port}`)).status, 403);
    } finally {
      await app.close();
    }
  });

  test("the standalone MCP door takes it as an option", async () => {
    const reg = notesRegistry();
    const ping = (port: number) =>
      raw(port, {
        method: "POST",
        path: "/",
        connect: BOUND,
        headers: {
          host: `${BOUND}:${port}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
    const closed = mcp(reg, { name: "notes" });
    const open = mcp(reg, { name: "notes", boundAddress: true });
    const a = await serve(async (req, res) => {
      await closed(req, res, undefined);
      return true;
    }, BOUND);
    const b = await serve(async (req, res) => {
      await open(req, res, undefined);
      return true;
    }, BOUND);
    try {
      assert.equal((await ping(a.port)).status, 403);
      assert.equal((await ping(b.port)).status, 200);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
