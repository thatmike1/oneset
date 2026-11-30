// another oneset app's actions, read from its catalog, as definitions this app can mount: the
// far side's JSON Schemas shown as they are, and each run one HTTP call to it. A connector or a
// second MCP server forwards an app's actions without restating their schemas
import { z } from "zod";
import type { ActionDef, CatalogEntry } from "./core.ts";
import { JOB_ACTION } from "./core.ts";
import { ActionError } from "./errors.ts";

export interface RemoteOptions {
  /** where the app's paths start, its base included: http://127.0.0.1:8098 or https://x.dev/kit */
  url: string;
  /**
   * sent with the catalog read and every run, such as `{ authorization: "Bearer …" }`; a function
   * gets the run's context (the caller, unless `around` builds another) and, for the catalog, undefined
   */
  headers?: Record<string, string> | ((ctx: unknown) => Record<string, string>);
  /** the far side's action names to take; default every one its catalog lists, but its job.get */
  only?: readonly string[];
  /**
   * the name each action gets here, from its name there; default the same. A prefix keeps two
   * apps apart: `(name) => \`nakup.${name}\``
   */
  rename?: (name: string) => string;
  /** the area each action gets here; default its area there */
  area?: string | ((entry: CatalogEntry) => string);
  /** default globalThis.fetch */
  fetch?: typeof globalThis.fetch;
  /**
   * how long one request may take (default 60 s, above the far side's longest job.get wait), and
   * how long a run may wait for a long action's job in all (default 30 minutes). Past either the
   * run fails with 504 `remote_timeout`; a job left running there goes on
   */
  timeouts?: { requestMs?: number; jobMs?: number };
}

/** a remote action: its definition, plus where it came from */
export type RemoteAction = ActionDef<string, z.ZodObject, Promise<unknown>, unknown> & {
  remote: { url: string; name: string };
};

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** what a failed fetch says went wrong: the socket's code, a redirect refused, or the message */
const causeOf = (err: unknown): string => {
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  return cause?.code ?? cause?.message ?? (err as Error).message;
};
const timedOut = (err: unknown) => (err as { name?: string }).name === "TimeoutError";

/** the far side's error, as it sent it: its status, code, message and issues */
async function failure(res: Response, url: string): Promise<ActionError> {
  const data = (await res.json().catch(() => null)) as { error?: Record<string, unknown> } | null;
  const error = data?.error ?? {};
  return new ActionError(
    res.status,
    typeof error.code === "string" ? error.code : "remote_failed",
    typeof error.message === "string" ? error.message : `${url} answered ${res.status}`,
    error.issues !== undefined ? { issues: error.issues } : {},
  );
}

/**
 * reads the app's catalog at `url` and returns its actions as definitions for `createRegistry`.
 * Each has the far side's input schema as `inputSchema` and a loose `input` (the far side
 * validates, and its invalid_input comes back as it sent it), keeps `mutates` and `long`, and runs
 * as one POST; a long one waits for the far side's job, so here too it is a long action with a job
 * of its own. Errors keep the far side's status, code and message; an unreachable app is 502
 * `remote_unreachable`. Throws when the catalog cannot be read, so a connector finds out at start
 */
export async function remoteActions(options: RemoteOptions): Promise<RemoteAction[]> {
  const root = trimSlash(options.url);
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const headersFor = (ctx: unknown): Record<string, string> =>
    typeof options.headers === "function" ? options.headers(ctx) : (options.headers ?? {});
  const requestMs = options.timeouts?.requestMs ?? 60_000;
  const jobMs = options.timeouts?.jobMs ?? 30 * 60_000;
  const timeout = (what: string) =>
    new ActionError(504, "remote_timeout", `${root} took longer than ${what} to answer`);

  async function post(path: string, body: unknown, ctx: unknown): Promise<Response> {
    // outside the fetch's own handling: a headers function that refuses the caller keeps its error
    const headers = { ...headersFor(ctx), "content-type": "application/json" };
    try {
      return await doFetch(`${root}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        // the headers may carry a key, so they never follow a redirect somewhere else
        redirect: "error",
        signal: AbortSignal.timeout(requestMs),
      });
    } catch (err) {
      if (timedOut(err)) throw timeout(`${requestMs} ms`);
      throw new ActionError(502, "remote_unreachable", `cannot reach ${root}: ${causeOf(err)}`);
    }
  }

  let res: Response;
  try {
    res = await doFetch(`${root}/api/actions`, {
      headers: headersFor(undefined),
      redirect: "error",
      signal: AbortSignal.timeout(requestMs),
    });
  } catch (err) {
    throw new Error(
      `oneset: cannot read the actions at ${root}: ${timedOut(err) ? "timed out" : causeOf(err)}`,
    );
  }
  if (!res.ok) {
    const err = await failure(res, root);
    throw new Error(`oneset: the actions at ${root} answered ${res.status} ${err.code}: ${err.message}`);
  }
  const catalog = (await res.json()) as { actions?: CatalogEntry[] };
  if (!Array.isArray(catalog.actions))
    throw new Error(`oneset: ${root}/api/actions is not an action catalog`);

  const only = options.only ? new Set(options.only) : null;
  if (only) {
    const listed = new Set(catalog.actions.map((a) => a.name));
    const missing = [...only].filter((name) => !listed.has(name));
    if (missing.length) throw new Error(`oneset: ${root} lists no action ${missing.join(", ")}`);
  }
  // the kit's job reader there is how a long run is waited for here, never an action of its own. It
  // exists only beside a long action, where an app may not name its own job.get, so without a long
  // action a job.get in the catalog is the app's and is taken like any other
  const kitJobs = catalog.actions.some((a) => a.long);
  const entries = catalog.actions.filter(
    (a) => !(kitJobs && a.name === JOB_ACTION) && (!only || only.has(a.name)),
  );

  return entries.map((entry) => {
    const path = `/api/actions/${encodeURIComponent(entry.name)}`;
    async function run(input: Record<string, unknown>, ctx: unknown): Promise<unknown> {
      const answer = await post(path, input, ctx);
      if (!answer.ok) throw await failure(answer, root);
      const data = (await answer.json()) as { result?: unknown; job?: { id: string } };
      if (!data.job) return data.result;
      // a long action there: read its job until it is done, as the CLI does, up to the job deadline
      const deadline = Date.now() + jobMs;
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) throw timeout(`${jobMs} ms for job ${data.job.id}`);
        const wait = Math.max(0, Math.min(30, Math.floor(left / 1000)));
        const read = await post(`/api/actions/${JOB_ACTION}`, { id: data.job.id, wait }, ctx);
        if (!read.ok) throw await failure(read, root);
        const job = (
          (await read.json()) as {
            result: { state: string; result?: unknown; error?: Record<string, unknown> };
          }
        ).result;
        if (job.state === "running") continue;
        if (job.state === "done") return job.result;
        const error = job.error ?? {};
        throw new ActionError(
          typeof error.status === "number" ? error.status : 500,
          typeof error.code === "string" ? error.code : "failed",
          typeof error.message === "string" ? error.message : "the job failed",
          error.issues !== undefined ? { issues: error.issues } : {},
        );
      }
    }
    const def: RemoteAction = {
      name: options.rename ? options.rename(entry.name) : entry.name,
      area: typeof options.area === "function" ? options.area(entry) : (options.area ?? entry.area),
      summary: entry.summary,
      mutates: entry.mutates,
      input: z.looseObject({}),
      inputSchema: entry.inputSchema,
      run: run as RemoteAction["run"],
      remote: { url: root, name: entry.name },
    };
    if (entry.long) def.long = true;
    return def;
  });
}
