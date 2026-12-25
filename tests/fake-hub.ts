// A stand-in for the Hugging Face Hub, on this computer, for the tests: the
// handful of addresses the app's client asks (server/train/hub.ts), answering
// the way the real one was seen to answer. Nothing here touches the internet.
import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeRepo {
  /** owner/name */
  id: string;
  sha?: string;
  likes?: number;
  downloads?: number;
  tags?: string[];
  private?: boolean;
  /** Its listing can be read, its files cannot. */
  gated?: boolean;
  /** Files by path. A string is served as text; `to` answers with a redirect to that address instead. */
  files: Record<string, Uint8Array | string | { to: string } | { bytes: Uint8Array; chunked: true }>;
}

export interface FakeHub {
  url: string;
  /** Every request it got, oldest first. */
  requests: { path: string; headers: http.IncomingHttpHeaders }[];
  close(): Promise<void>;
}

export const FAKE_SHA = "0123456789abcdef0123456789abcdef01234567";

const bytesOf = (file: FakeRepo["files"][string]): Uint8Array | null =>
  typeof file === "string" ? new TextEncoder().encode(file) : file instanceof Uint8Array ? file : "bytes" in file ? file.bytes : null;

export async function startFakeHub(repos: FakeRepo[]): Promise<FakeHub> {
  const requests: FakeHub["requests"] = [];
  const find = (id: string): FakeRepo | undefined => repos.find((repo) => repo.id.toLowerCase() === id.toLowerCase());
  const listing = (repo: FakeRepo, sizes: boolean): object => ({
    _id: "fake",
    id: repo.id,
    modelId: repo.id,
    private: false,
    gated: repo.gated ? "manual" : false,
    sha: repo.sha ?? FAKE_SHA,
    likes: repo.likes ?? 0,
    downloads: repo.downloads ?? 0,
    lastModified: "2026-09-01T15:18:45.000Z",
    tags: repo.tags ?? ["onnx", "microduck"],
    siblings: Object.entries(repo.files).map(([rfilename, file]) => (sizes ? { rfilename, size: bytesOf(file)?.byteLength ?? 1000 } : { rfilename })),
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    requests.push({ path: url.pathname + url.search, headers: req.headers });
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    };
    const parts = url.pathname.split("/").filter(Boolean);

    if (url.pathname === "/api/models") {
      const words = (url.searchParams.get("search") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const hits = repos
        .filter((repo) => !repo.private && words.every((word) => repo.id.toLowerCase().includes(word)))
        .sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0))
        .slice(0, Number(url.searchParams.get("limit") ?? 10));
      return json(200, hits.map((repo) => listing(repo, false)));
    }
    if (parts[0] === "api" && parts[1] === "models" && parts.length >= 4) {
      const repo = find(`${parts[2]}/${parts[3]}`);
      // The real Hub answers a missing repo and a private one alike.
      if (!repo || repo.private) return json(401, { error: "Invalid username or password." });
      if (parts[4] === "revision" && parts[5] !== (repo.sha ?? FAKE_SHA) && parts[5] !== "main") return json(404, { error: "Revision not found" });
      return json(200, listing(repo, true));
    }
    if (parts[2] === "resolve" || parts[0] === "cdn") {
      const cdn = parts[0] === "cdn";
      const repo = find(cdn ? `${parts[1]}/${parts[2]}` : `${parts[0]}/${parts[1]}`);
      if (!repo || repo.private) return json(401, { error: "Invalid username or password." });
      if (repo.gated) return void res.writeHead(401, { "Content-Type": "text/plain" }).end(`Access to model ${repo.id} is restricted.`);
      if (!cdn && parts[3] !== (repo.sha ?? FAKE_SHA) && parts[3] !== "main") return void res.writeHead(404).end("Revision not found");
      const path = parts.slice(cdn ? 3 : 4).join("/");
      const file = repo.files[path];
      if (file === undefined) return void res.writeHead(404, { "Content-Type": "text/plain" }).end("Entry not found");
      if (typeof file === "object" && "to" in file) return void res.writeHead(302, { Location: file.to }).end();
      // A network is handed over by another address, as the real Hub hands large files to its file servers.
      if (!cdn && path.endsWith(".onnx")) return void res.writeHead(302, { Location: `/cdn/${repo.id}/${path}` }).end();
      const bytes = bytesOf(file) as Uint8Array;
      if (typeof file === "object" && "chunked" in file) {
        // No length up front: the size is only known by counting.
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        for (let at = 0; at < bytes.byteLength; at += 1 << 20) res.write(bytes.subarray(at, at + (1 << 20)));
        return void res.end();
      }
      return void res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.byteLength) }).end(bytes);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

/** A manifest as people publish one beside a policy.onnx (schema 2), with whatever differs. */
export function manifest(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 2,
    model_api: 1,
    obs_len: 61,
    action_len: 14,
    robot: { model: "microduck", hw_rev: 1, servos: "xl330", control_hz: 50 },
    kind: "episodic",
    entry_pose: "standing",
    command: { encoding: "constant", idle: [0, 0, 0] },
    ...fields,
  });
}
