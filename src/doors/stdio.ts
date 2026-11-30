// the MCP door over stdio: newline-delimited JSON-RPC on stdin and stdout, for a client that
// starts the app's own process (`claude mcp add notes -- node mcp.mjs`). It answers exactly as the
// HTTP door does (the same tools, instructions and errors), for one caller fixed at start, since
// whoever launched the process is the one calling
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { AnyAction, DoorOptions, Registry } from "../core.ts";
import { isMessage, mcpAnswerer, RpcError } from "./mcp.ts";

interface BaseStdioOptions<Def> extends Omit<DoorOptions<Def>, "name"> {
  /** the server name agents see */
  name: string;
  /** default 1.0.0 */
  version?: string;
  /** how an agent should use these tools, sent in `initialize` */
  instructions?: string;
  /** default process.stdin */
  input?: Readable;
  /** default process.stdout; nothing else may write to it, so log to stderr */
  output?: Writable;
}

export type StdioOptions<Def = AnyAction, Caller = any> = BaseStdioOptions<Def> &
  (undefined extends Caller ? { caller?: Caller } : { caller: Caller });

export interface StdioServer {
  /**
   * settles when the transport ends: once the input has ended and every request still running has
   * been answered, at once on close(), or when the input or output stream fails
   */
  readonly closed: Promise<void>;
  /** stops reading, starts nothing more, and stops waiting on running requests without answering them */
  close(): void;
}

/**
 * serves the registry's tools over stdio until the input ends. The caller is the one value every
 * call runs as (allow, the door's list rule and around see it); draft-7 schemas by default, as
 * over HTTP. A request the client cancels (`notifications/cancelled`) stops waiting and gets no
 * answer, as MCP asks
 */
export function stdio<R extends Registry<any, any, any, any, any>>(
  reg: R,
  options: StdioOptions<
    R extends Registry<any, any, any, any, infer Def> ? Def : AnyAction,
    R extends Registry<any, infer C, any, any, any> ? C : any
  >,
): StdioServer {
  const {
    name,
    version = "1.0.0",
    instructions,
    input = process.stdin,
    output = process.stdout,
    caller,
    draft = "draft-7",
    ...door
  } = options as BaseStdioOptions<AnyAction> & { caller?: unknown };
  const { answer } = mcpAnswerer(reg as Registry, {
    ...door,
    draft,
    name,
    version,
    ...(instructions !== undefined ? { instructions } : {}),
  });

  // ended: no new request starts and nothing more is written
  let ended = false;
  const send = (message: unknown) => {
    if (!ended && !output.writableEnded && !output.destroyed) output.write(`${JSON.stringify(message)}\n`);
  };
  const fail = (id: string | number | null, code: number, message: string) =>
    send({ jsonrpc: "2.0", id, error: { code, message } });

  /** requests still running, by id, so a cancellation can stop one */
  const running = new Map<string | number, AbortController>();
  const pending = new Set<Promise<void>>();

  async function handle(id: string | number, msg: Parameters<typeof answer>[0]): Promise<void> {
    const controller = new AbortController();
    running.set(id, controller);
    try {
      const result = await answer(msg, caller, controller.signal);
      if (!controller.signal.aborted) send({ jsonrpc: "2.0", id, result });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof RpcError) fail(id, err.rpcCode, err.message);
      else {
        console.error("oneset: an MCP request failed", err);
        fail(id, -32603, "Internal error");
      }
    } finally {
      if (running.get(id) === controller) running.delete(id);
    }
  }

  function line(text: string): void {
    if (ended || text.trim() === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      fail(null, -32700, "Parse error: Invalid JSON");
      return;
    }
    // one message per line, as 2025-06-18 and later have it; a batch is refused whole
    if (Array.isArray(msg)) {
      fail(null, -32600, "Invalid Request: batches are not supported, send one message per line");
      return;
    }
    if (!isMessage(msg)) {
      fail(null, -32600, "Invalid Request: not a JSON-RPC 2.0 message");
      return;
    }
    // a response from the client: this server asks nothing, so there is nothing to match it to
    if (msg.method === undefined) return;
    if (msg.id === undefined) {
      if (msg.method === "notifications/cancelled") {
        const target = (msg.params as { requestId?: unknown } | undefined)?.requestId;
        if (typeof target === "string" || typeof target === "number") running.get(target)?.abort();
      }
      return;
    }
    const work = handle(msg.id, msg);
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }

  let settle = () => {};
  const closed = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const reader = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  reader.on("line", line);
  /** the transport is over: nothing new starts, waiting requests stop, closed settles now */
  function end(): void {
    if (ended) return;
    ended = true;
    for (const controller of running.values()) controller.abort();
    reader.close();
    settle();
  }
  // the input ending is the client leaving: what is running still gets its answer, then closed settles
  reader.once("close", () => {
    if (!ended) void Promise.allSettled([...pending]).then(end);
  });
  // a broken pipe on either side ends the transport instead of an unhandled error ending the process
  const broken = (err: unknown) => {
    if (!ended) console.error("oneset: the stdio MCP transport broke, so it stops", err);
    end();
  };
  output.on("error", broken);
  input.on("error", broken);
  return { closed, close: end };
}
