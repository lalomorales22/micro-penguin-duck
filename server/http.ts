// A small HTTP toolkit: routes, JSON bodies, static files and the rules about
// who may talk to this server. No framework — the whole surface is here.
import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  /** The request comes from this computer itself. */
  local: boolean;
  body<T = Record<string, unknown>>(): Promise<T>;
}

export type Handler = (ctx: Context) => unknown | Promise<unknown>;

interface Route { method: string; parts: string[]; handler: Handler; open: boolean }

const MAX_BODY = 6 * 1024 * 1024;

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/**
 * Names this server answers to. A page on some other website cannot aim a
 * browser at us under a made-up name (DNS rebinding) and be believed.
 */
export function hostAllowed(host: string | undefined, also?: string): boolean {
  if (!host) return false;
  let name = host.trim().toLowerCase();
  if (name.startsWith("[")) name = name.slice(1, name.indexOf("]"));
  else name = name.replace(/:\d+$/, "");
  if (also && name === also.toLowerCase()) return true;
  if (name === "localhost" || name.endsWith(".local") || name.endsWith(".localhost")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return true;
  if (/^[0-9a-f:]+$/.test(name) && name.includes(":")) return true;
  return name === os.hostname().toLowerCase();
}

/** A request that changes something must come from our own pages. */
export function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true; // not a browser cross-site request (curl, same-origin GET)
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export const tokenFor = (code: string): string => createHash("sha256").update(`micro-penguin-duck:${code}`).digest("hex");

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

export class Router {
  readonly #routes: Route[] = [];

  /** `open` routes answer before a device has been let in (the lock screen needs them). */
  add(method: string, pattern: string, handler: Handler, open = false): void {
    this.#routes.push({ method, parts: pattern.split("/").filter(Boolean), handler, open });
  }

  find(method: string, pathname: string): { route: Route; params: Record<string, string> } | "wrong-method" | null {
    const parts = pathname.split("/").filter(Boolean);
    let pathMatched = false;
    for (const route of this.#routes) {
      if (route.parts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < parts.length && ok; i++) {
        const want = route.parts[i];
        if (want.startsWith(":")) {
          try {
            params[want.slice(1)] = decodeURIComponent(parts[i]);
          } catch {
            ok = false;
          }
        } else if (want !== parts[i]) ok = false;
      }
      if (!ok) continue;
      pathMatched = true;
      if (route.method === method) return { route, params };
    }
    return pathMatched ? "wrong-method" : null;
  }
}

export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, "That is too large to send."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export function sendJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(text), ...headers });
  res.end(text);
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".bin": "application/octet-stream", ".wasm": "application/wasm", ".webmanifest": "application/manifest+json", ".mp4": "video/mp4",
  ".txt": "text/plain; charset=utf-8", ".map": "application/json",
};

/**
 * Serve one file from below `root`. Returns false when there is no such file.
 * A `.gz` twin next to the file is sent instead when the browser takes gzip.
 */
export function sendFile(req: IncomingMessage, res: ServerResponse, root: string, relative: string, cache: string): boolean {
  const file = path.resolve(root, `.${path.posix.normalize(`/${relative}`)}`);
  if (file !== root && !file.startsWith(root + path.sep)) return false;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers: Record<string, string | number> = {
    "Content-Type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": cache,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    // The remote must not be drawn inside another site's page, where a click could be steered onto it.
    "Content-Security-Policy": "frame-ancestors 'self'",
    "X-Frame-Options": "SAMEORIGIN",
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  let send = file;
  if (/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")) && fs.existsSync(`${file}.gz`)) {
    send = `${file}.gz`;
    headers["Content-Encoding"] = "gzip";
    headers.Vary = "Accept-Encoding";
    headers["Content-Length"] = fs.statSync(send).size;
  } else {
    headers["Content-Length"] = stat.size;
  }
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  fs.createReadStream(send).pipe(res);
  return true;
}

/** Addresses other devices on the network can reach this computer at. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === "IPv4" && !item.internal && !item.address.startsWith("169.254.")) out.push(item.address);
    }
  }
  return out;
}
