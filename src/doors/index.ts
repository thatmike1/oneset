// the doors: one mount on the app's own node:http server that serves the HTTP API, MCP, the
// CLI, the skill, the browser client, the change stream and the setup page, behind the guard
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AnyAction, Change, DoorOptions, Registry } from "../core.ts";
import { ActionError } from "../errors.ts";
import {
  type AppInfo,
  browserSource,
  cliSource,
  SETUP_CSP,
  setupPage,
  skillMarkdown,
  slugOf,
} from "./files.ts";
import { createGuard, type GuardOptions, isLoopback } from "./guard.ts";
import { mcp, sendRefusal } from "./mcp.ts";
import { openapi } from "./openapi.ts";
import { sendError, sendJson, sendText } from "./respond.ts";
import { openStream } from "./stream.ts";

export { envPrefixOf, slugOf } from "./files.ts";
export { createGuard, type Guard, type GuardOptions, isLoopback } from "./guard.ts";
export {
  LATEST_PROTOCOL_VERSION,
  type McpHandler,
  type McpOptions,
  mcp,
  mcpTools,
  PROTOCOL_VERSIONS,
} from "./mcp.ts";
export { type OpenApiInfo, openapi } from "./openapi.ts";
export { errorBody } from "./respond.ts";
export { type StdioOptions, type StdioServer, stdio } from "./stdio.ts";

/** which of the kit's doors a caller is being resolved for */
export type DoorKind = "http" | "mcp" | "stream" | "skill";

type CallerOf<R> = R extends Registry<any, infer C, any, any, any> ? C : never;
type DefOf<R> = R extends Registry<any, any, any, any, infer Def> ? Def : AnyAction;

export type DoorSettings<Def = AnyAction, Caller = any> = Omit<DoorOptions<Def, Caller>, "name">;

interface BaseOptions<Def, Caller> extends GuardOptions {
  /** the app's name: the MCP server name, the CLI's file and command, the skill's name */
  name: string;
  /** the app's version, which MCP clients see beside its name; default 1.0.0 */
  version?: string;
  /** how an agent should use the tools: MCP `instructions` and the skill's body */
  instructions?: string;
  /** when an agent should reach for them: the skill's trigger line */
  when?: string;
  /** moves every path under a prefix, e.g. `/kit` */
  base?: string;
  /**
   * the address the CLI, skill and setup page give out; by default the address the request
   * came to (`http://<Host>`)
   */
  url?: string;
  /** a non-loopback host with no `caller` refuses to start unless this is set */
  openWithoutSignIn?: boolean;
  /**
   * without a `base`, the mount says once at startup, on stderr, which root paths it answers
   * ahead of the app's own routes; this hushes it
   */
  quiet?: boolean;
  /**
   * whether a stream subscriber hears a change at all, for an app whose one stream serves parties
   * that must not learn of each other's changes (tenants). It sees the change, the subscriber's
   * caller and the caller whose run made it. Default: every subscriber, with a bare event for an
   * action it may not run. Only exactly `true` lets a change through: a promise is silence, and a
   * throw or a rejected promise is logged and counts as false
   */
  hears?(change: Change, subscriber: Caller, by: Caller): boolean;
  /** options for the HTTP door: `list`, `describe`, `render`, `draft` */
  http?: DoorSettings<Def, Caller>;
  /** options for the MCP door: `list`, `describe`, `render`, `draft` (default draft-7), `version` (the top-level one wins) */
  mcp?: DoorSettings<Def, Caller> & { version?: string };
}

/** resolves the caller for a request, or throws (an ActionError with headers for a challenge) */
export type ResolveCaller<Caller> = (req: IncomingMessage, door: DoorKind) => Caller | Promise<Caller>;

export type DoorsOptions<Def = AnyAction, Caller = any> = BaseOptions<Def, Caller> &
  (undefined extends Caller ? { caller?: ResolveCaller<Caller> } : { caller: ResolveCaller<Caller> });

/** a mount: answers the request and returns true, or returns false for the app's own paths */
export type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

/** what `doors()` returns: the mount, and the paths it answers */
export type DoorsHandler = Handler & {
  /** every path the mount answers, base included, so an app can check them against its own routes */
  readonly paths: readonly string[];
};

type RouteKind = "catalog" | "openapi" | "run" | "mcp" | "stream" | "cli" | "skill" | "browser" | "setup";

/**
 * mounts every door on the app's server: `if (await handle(req, res)) return;` answers the
 * kit's paths and returns false for the app's own
 */
export function doors<R extends Registry<any, any, any, any, any>>(
  reg: R,
  options: DoorsOptions<DefOf<R>, CallerOf<R>>,
): DoorsHandler {
  const opts = options as BaseOptions<AnyAction, unknown> & { caller?: ResolveCaller<unknown> };
  if (!opts || typeof opts.name !== "string") throw new Error("oneset: doors() needs the app's name");
  const slug = slugOf(opts.name);
  const base = opts.base ?? "";
  if (base !== "" && !/^(\/[^/]+)+$/.test(base)) {
    throw new Error(`oneset: base must start with a slash and not end with one, like "/kit" (got "${base}")`);
  }
  // the public address is a host the app answers on, so the guard and the no-sign-in check count it
  let urlHost: string | undefined;
  if (opts.url !== undefined) {
    try {
      urlHost = new URL(opts.url).host.toLowerCase();
    } catch {
      throw new Error(
        `oneset: url must be an absolute address like https://notes.example.com (got "${opts.url}")`,
      );
    }
  }
  const hosts = [...(opts.hosts ?? []), ...(urlHost && !isLoopback(urlHost) ? [urlHost] : [])];
  const foreign = hosts.filter((h) => !isLoopback(h));
  if (foreign.length > 0 && !opts.caller && !opts.openWithoutSignIn) {
    throw new Error(
      `oneset: ${foreign.join(", ")} is not a loopback host and there is no \`caller\`, so anyone could ` +
        "run every action. Pass a `caller` that signs requests in, or `openWithoutSignIn: true` if that is intended.",
    );
  }
  // the server's own bound address is a host it answers on once someone has decided who may call
  const boundAddress = opts.boundAddress ?? Boolean(opts.caller || opts.openWithoutSignIn);
  const guard = createGuard({ ...opts, hosts, boundAddress });
  const registry = reg as Registry;
  const http = registry.door({ ...(opts.http as DoorSettings), name: "http" });
  const mcpHandle = mcp(registry, {
    ...(opts.mcp as DoorSettings),
    name: opts.name,
    ...(opts.version !== undefined ? { version: opts.version } : {}),
    ...(opts.instructions ? { instructions: opts.instructions } : {}),
    // 0 is a cap too, so only a missing one falls back to the default
    ...(opts.maxBody !== undefined ? { maxBody: opts.maxBody } : {}),
    hosts,
    boundAddress,
    ...(opts.origins ? { origins: opts.origins } : {}),
  });
  const resolve = async (req: IncomingMessage, door: DoorKind) =>
    opts.caller ? opts.caller(req, door) : undefined;

  /** the app as the served files describe it, at the address this request came to */
  function appInfo(req: IncomingMessage): AppInfo {
    const origin = (opts.url ?? `http://${req.headers.host}`).replace(/\/$/, "");
    const info: AppInfo = { name: opts.name, slug, url: `${origin}${base}`, signIn: Boolean(opts.caller) };
    if (opts.instructions) info.instructions = opts.instructions;
    if (opts.when) info.when = opts.when;
    return info;
  }

  const routes: Record<string, { kind: RouteKind; methods: string[] }> = {
    "/api/actions": { kind: "catalog", methods: ["GET"] },
    "/api/openapi.json": { kind: "openapi", methods: ["GET"] },
    // the MCP handler answers every method itself (GET and DELETE get its 405)
    "/mcp": { kind: "mcp", methods: [] },
    [`/cli/${slug}.mjs`]: { kind: "cli", methods: ["GET"] },
    "/skill/SKILL.md": { kind: "skill", methods: ["GET"] },
    "/actions.js": { kind: "browser", methods: ["GET"] },
    "/setup": { kind: "setup", methods: ["GET"] },
  };

  /** an action name from the path, still percent-encoded; decoded behind the guard */
  function route(
    path: string,
    method: string,
  ): { kind: RouteKind; methods: string[]; action?: string } | null {
    const fixed = routes[path];
    if (fixed) return fixed;
    // GET is the stream; POST runs an action that happens to be called "stream"
    if (path === "/api/actions/stream" && method === "GET") return { kind: "stream", methods: ["GET"] };
    const run = /^\/api\/actions\/([^/]+)$/.exec(path);
    if (run)
      return {
        kind: "run",
        methods: path === "/api/actions/stream" ? ["GET", "POST"] : ["POST"],
        action: run[1] ?? "",
      };
    return null;
  }

  function decodeAction(encoded: string): string {
    try {
      return decodeURIComponent(encoded);
    } catch {
      throw new ActionError(400, "bad_path", "the action name in the path is not valid percent-encoding");
    }
  }

  const paths = [
    "/api/actions",
    "/api/actions/<name>",
    "/api/actions/stream",
    ...Object.keys(routes).filter((p) => p !== "/api/actions"),
  ].map((p) => `${base}${p}`);
  if (!base && !opts.quiet) {
    console.warn(
      `oneset: ${opts.name} answers ${paths.join(", ")} before the app's own routes ` +
        "(the base option moves them under a prefix, quiet: true hushes this line)",
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    let path: string;
    try {
      path = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      // a request target no URL parses (`//`, `//[`) is none of the kit's paths
      return false;
    }
    if (base) {
      if (path !== base && !path.startsWith(`${base}/`)) return false;
      path = path.slice(base.length) || "/";
    }
    const method = req.method ?? "GET";
    const r = route(path, method);
    if (!r) return false;
    try {
      // the guard answers before any caller is resolved; at /mcp in MCP's own error shape
      try {
        guard.check(req);
      } catch (err) {
        if (r.kind !== "mcp") throw err;
        sendRefusal(res, err as ActionError);
        return true;
      }
      if (r.kind === "mcp") {
        // the caller is resolved after the request passes MCP's own checks, as HTTP reads its body first
        await mcpHandle.resolving(req, res, () => resolve(req, "mcp"));
        return true;
      }
      if (!r.methods.includes(method) || (r.kind === "run" && method !== "POST")) {
        throw new ActionError(405, "method_not_allowed", `${method} is not allowed here`, {
          headers: { allow: r.methods.join(", ") },
        });
      }
      switch (r.kind) {
        case "catalog": {
          const caller = await resolve(req, "http");
          sendJson(res, 200, { app: opts.name, actions: http.catalog(caller) });
          break;
        }
        case "openapi": {
          // what this caller may run, as the catalog lists it
          const caller = await resolve(req, "http");
          const info = appInfo(req);
          sendJson(
            res,
            200,
            openapi(http, caller, {
              title: opts.name,
              version: opts.version ?? "1.0.0",
              ...(opts.when ? { description: opts.when } : {}),
              url: info.url,
              signIn: info.signIn,
            }),
          );
          break;
        }
        case "run": {
          // a reader that leaves stops a waiting job.get; nothing else listens to it. Listening
          // starts before the body and the caller are awaited, so a client gone by then counts too
          const left = new AbortController();
          res.on("close", () => left.abort());
          if (res.destroyed) left.abort();
          const name = decodeAction(r.action ?? "");
          const input = await guard.readJson(req);
          const caller = await resolve(req, "http");
          // an action this door hides answers as an unknown one, the same 404, so a guess learns nothing
          const result = await Promise.resolve()
            .then(() => http.run(name, input, caller, { signal: left.signal }))
            .catch((err: unknown) => {
              throw err instanceof ActionError && err.code === "not_listed" ? registry.unknown(name) : err;
            });
          // a long action's start: 202 Accepted with { job }, read with job.get
          if (http.starts(name)) sendJson(res, 202, result);
          else sendJson(res, 200, { result });
          break;
        }
        case "stream": {
          // each subscriber hears what its caller may know: the http door's listing, and a job
          // id only for its owner (with no sign-in, everyone is the one person)
          const caller = await resolve(req, "stream");
          openStream(registry, req, res, (change, from) => {
            if (opts.hears) {
              // an app with several parties on one stream narrows who hears a change at all
              // only exactly true lets a change through: a promise, even one of true, is silence,
              // and its rejection is logged like a throw so it can never take the process down
              const failed = (err: unknown) =>
                console.error("oneset: the hears hook failed, so this subscriber hears nothing", err);
              let heard = false;
              try {
                const out: unknown = opts.hears(change, caller, from.caller);
                if (out !== null && (typeof out === "object" || typeof out === "function")) {
                  const then = (out as { then?: unknown }).then;
                  if (typeof then === "function") {
                    try {
                      then.call(out, undefined, failed);
                    } catch (err) {
                      failed(err);
                    }
                  }
                }
                heard = out === true;
              } catch (err) {
                failed(err);
              }
              if (!heard) return null;
            }
            return http.changeFor(change, caller, !opts.caller);
          });
          break;
        }
        case "skill": {
          const caller = await resolve(req, "skill");
          sendText(
            res,
            200,
            "text/markdown; charset=utf-8",
            skillMarkdown(appInfo(req), mcpHandle.door.catalog(caller)),
          );
          break;
        }
        case "cli":
          sendText(res, 200, "text/javascript; charset=utf-8", cliSource(appInfo(req)));
          break;
        case "browser":
          sendText(res, 200, "text/javascript; charset=utf-8", browserSource(appInfo(req)));
          break;
        case "setup":
          sendText(res, 200, "text/html; charset=utf-8", setupPage(appInfo(req)), {
            "x-content-type-options": "nosniff",
            "content-security-policy": SETUP_CSP,
            "referrer-policy": "same-origin",
          });
          break;
      }
    } catch (err) {
      sendError(res, err);
    }
    return true;
  }
  return Object.assign(handle, { paths });
}
