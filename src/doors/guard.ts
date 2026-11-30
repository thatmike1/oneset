// the guard every app used to hand-write: foreign Host and Origin refused, JSON bodies only,
// bodies capped. Always on, with or without sign-in; a request with no Origin passes, since
// agents and CLIs send none
import type { IncomingMessage } from "node:http";
import { ActionError } from "../errors.ts";

export interface GuardOptions {
  /** Host names to accept besides the loopback names on the listening port, e.g. `notes.example.com` */
  hosts?: string[];
  /** Origins to accept besides the accepted hosts' own, e.g. a connector's `https://chatgpt.com` */
  origins?: string[];
  /** the largest body accepted, in bytes; default 1 MiB */
  maxBody?: number;
  /**
   * accept the address the request arrived on as its Host (`172.18.0.1:8098` for a server bound
   * to a docker bridge), which DNS rebinding cannot produce. `doors()` turns it on when there is a
   * `caller` or `openWithoutSignIn`; off, a server on 0.0.0.0 with no sign-in keeps its public IP
   * closed
   */
  boundAddress?: boolean;
}

const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

/** whether a host name (with or without a port) is a loopback name */
export function isLoopback(host: string): boolean {
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : (host.split(":")[0] ?? "");
  return name === "localhost" || name === "[::1]" || /^127(\.\d{1,3}){3}$/.test(name);
}

/**
 * a host name in one spelling, as a browser would serialize it: IPv6 compressed and lowercase, an
 * IPv4-mapped IPv6 address as its plain IPv4 (`[::ffff:7f00:2]` and `127.0.0.2` are one address).
 * Null for anything that is not a bare name or a bracketed IPv6 literal
 */
function canonicalName(name: string): string | null {
  if (!/^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)$/.test(name)) return null;
  let canon: string;
  try {
    canon = new URL(`http://${name}/`).hostname;
  } catch {
    return null;
  }
  const mapped = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(canon);
  if (!mapped) return canon;
  const hi = Number.parseInt(mapped[1] ?? "0", 16);
  const lo = Number.parseInt(mapped[2] ?? "0", 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** a Host header as name and port (undefined when it names none) */
function parseHost(host: string): { name: string; port: number | undefined } | null {
  const m = /^(\[[^\]]*\]|[^:]*)(?::(\d{1,5}))?$/.exec(host);
  if (!m) return null;
  const name = canonicalName(m[1] ?? "");
  return name === null ? null : { name, port: m[2] === undefined ? undefined : Number(m[2]) };
}

/** the address and port a request arrived on, the name in canonical spelling */
function ownAddress(req: IncomingMessage): { name: string; port: number } | null {
  const address = req.socket.localAddress;
  const port = req.socket.localPort;
  if (!address || port === undefined) return null;
  const name = canonicalName(address.includes(":") ? `[${address}]` : address);
  return name === null ? null : { name, port };
}

/**
 * whether a Host names the address the request arrived on. A Host with no port names the scheme's
 * default, so it matches a server on 80 or 443
 */
function isOwnHost(host: string, req: IncomingMessage): boolean {
  const own = ownAddress(req);
  const asked = parseHost(host);
  if (!own || !asked || asked.name !== own.name) return false;
  return asked.port === undefined ? own.port === 80 || own.port === 443 : asked.port === own.port;
}

/** whether a serialized Origin is a page on the address the request arrived on, its port included */
function isOwnOrigin(url: URL, req: IncomingMessage): boolean {
  const own = ownAddress(req);
  if (!own || canonicalName(url.hostname) !== own.name) return false;
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return port === own.port;
}

export interface Guard {
  /** throws for a foreign Host or Origin */
  check(req: IncomingMessage): void;
  /** reads a JSON body: JSON content type only, size capped, `{}` when empty */
  readJson(req: IncomingMessage): Promise<unknown>;
}

/** the body cap, checked once so every door reads the same number: a whole number of bytes, 0 or more */
export function maxBodyOf(options: { maxBody?: number | undefined }): number {
  const maxBody = options.maxBody ?? 1024 * 1024;
  if (!Number.isSafeInteger(maxBody) || maxBody < 0) {
    throw new Error(`oneset: maxBody must be a whole number of bytes, 0 or more (got ${maxBody})`);
  }
  return maxBody;
}

export function createGuard(options: GuardOptions = {}): Guard {
  const maxBody = maxBodyOf(options);
  const extraHosts = new Set((options.hosts ?? []).map((h) => h.toLowerCase()));
  const extraOrigins = new Set((options.origins ?? []).map((o) => o.toLowerCase().replace(/\/$/, "")));

  function hostAllowed(host: string, port: number | undefined): boolean {
    const h = host.toLowerCase();
    if (extraHosts.has(h)) return true;
    for (const name of LOOPBACK) {
      if (h === `${name}:${port}`) return true;
      if (port === 80 && h === name) return true;
    }
    return false;
  }

  function check(req: IncomingMessage): void {
    const port = req.socket.localPort;
    const host = req.headers.host ?? "";
    if (!hostAllowed(host, port)) {
      const own = isOwnHost(host, req);
      if (!(own && options.boundAddress)) {
        const why = own
          ? ": it is this server's own address, which is accepted only with a `caller` or `openWithoutSignIn`, or when listed in `hosts`"
          : "; list it in `hosts` if the app answers on it";
        throw new ActionError(
          403,
          "foreign_host",
          `requests for host ${host || "(none)"} are refused here${why}`,
        );
      }
    }
    const origin = req.headers.origin;
    if (origin === undefined) return;
    const o = origin.toLowerCase();
    if (extraOrigins.has(o)) return;
    let originHost: string | null = null;
    let originUrl: URL | null = null;
    try {
      const url = new URL(o);
      const web = url.protocol === "http:" || url.protocol === "https:";
      // only a serialized origin, scheme, host and an optional port, as a browser sends it: a URL
      // with credentials, a path, a query or a non-canonical host is not one, though its host may match
      const defaultPort = url.protocol === "http:" ? "80" : "443";
      if (web && (o === url.origin || o === `${url.origin}:${defaultPort}`)) {
        originHost = url.host;
        originUrl = url;
      }
    } catch {}
    // URL drops a default port, so compare against the bare name for :80 and :443 too
    if (originHost && (hostAllowed(originHost, port) || extraHosts.has(originHost))) return;
    // a page served from the bound address itself, when that address is accepted as a host
    if (originUrl && options.boundAddress && isOwnOrigin(originUrl, req)) return;
    throw new ActionError(403, "foreign_origin", `requests from ${origin} are refused here`);
  }

  async function readJson(req: IncomingMessage): Promise<unknown> {
    const type = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (type !== "application/json") {
      throw new ActionError(415, "json_only", "send a JSON body with content-type application/json");
    }
    const tooLarge = () =>
      new ActionError(413, "too_large", `the body is larger than ${maxBody} bytes`, {
        headers: { connection: "close" },
      });
    const declared = Number(req.headers["content-length"] ?? Number.NaN);
    if (declared > maxBody) throw tooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > maxBody) throw tooLarge();
      chunks.push(chunk as Buffer);
    }
    if (size === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new ActionError(400, "bad_json", "the body is not valid JSON");
    }
  }

  return { check, readJson };
}
