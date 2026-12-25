// Talking to the app's own server.

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** A reply, and how many pushes the server had sent when it made it. */
export interface Dated<T> {
  reply: T;
  /** Infinity when the server did not say (an older copy of the app): the reply then always counts as the newest word. */
  at: number;
}

async function send<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<Dated<T>> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, credentials: "same-origin", signal });
  } catch (error) {
    if ((error as Error).name === "AbortError") throw error;
    throw new ApiError(0, "The app's server is not answering. Is it still running on the computer?");
  }
  const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok) throw new ApiError(response.status, data?.error ?? `The server answered with an error (${response.status}).`);
  const at = Number(response.headers.get("X-Pushes") ?? Number.POSITIVE_INFINITY);
  return { reply: data as T, at: Number.isNaN(at) ? Number.POSITIVE_INFINITY : at };
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: body === undefined ? undefined : { "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

export async function api<T = unknown>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return (await send<T>(path, json(method, body), signal)).reply;
}

/** The same, with the reply's place among the pushes: for answers that also arrive as pushed news. */
export function dated<T = unknown>(method: string, path: string, body?: unknown): Promise<Dated<T>> {
  return send<T>(path, json(method, body));
}

/** Send a file as the body, with what it is about in the address. */
export function upload<T = unknown>(path: string, about: Record<string, string | undefined>, file: Blob): Promise<Dated<T>> {
  const query = new URLSearchParams(Object.entries(about).filter((pair): pair is [string, string] => typeof pair[1] === "string" && pair[1] !== ""));
  return send<T>(`${path}?${query}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file });
}
