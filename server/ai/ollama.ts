// A local model served by Ollama — on this computer or on another machine on
// the network (a Mac mini in a cupboard, say). Only two calls are used: list
// the models, and chat with the answer held to a JSON shape.

export interface OllamaModel { name: string; size: number; parameters: string; family: string }

export class AiError extends Error {}

const clean = (host: string): string => {
  let url = host.trim();
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  return url.replace(/\/+$/, "");
};

export const normalizeHost = clean;

export async function listModels(host: string, timeoutMs = 2500): Promise<OllamaModel[]> {
  const base = clean(host);
  if (!base) throw new AiError("No Ollama address is set.");
  let response: Response;
  try {
    response = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new AiError(`Nothing answered at ${base}. Is Ollama running there, and is that machine on this network?`);
  }
  if (!response.ok) throw new AiError(`${base} answered, but not like Ollama does (HTTP ${response.status}).`);
  const data = (await response.json().catch(() => null)) as { models?: { name?: string; size?: number; details?: { parameter_size?: string; family?: string } }[] } | null;
  if (!data || !Array.isArray(data.models)) throw new AiError(`${base} answered, but not like Ollama does.`);
  return data.models
    .filter((m) => typeof m.name === "string")
    .map((m) => ({ name: m.name as string, size: m.size ?? 0, parameters: m.details?.parameter_size ?? "", family: m.details?.family ?? "" }));
}

/** Models that only make embeddings cannot write a move. */
export const canChat = (model: OllamaModel): boolean => !/embed|bge-|minilm|nomic/i.test(model.name);

/** Places an Ollama server is likely to be, most wanted first: where you said, where it answered before, this computer. */
export function candidates(configured: string, seen: readonly string[] = []): string[] {
  const list = [...new Set([configured, ...seen, process.env.OLLAMA_HOST ?? "", "http://127.0.0.1:11434"].map(clean).filter(Boolean))];
  // A machine on the network that was set up for this is preferred to this computer whenever it answers.
  const here = (host: string): boolean => /^https?:\/\/(127\.|localhost\b|\[::1\])/i.test(host);
  return [...list.filter((host) => !here(host)), ...list.filter(here)];
}

/** The first candidate that answers, with what it serves. */
export async function detect(configured: string, seen: readonly string[] = []): Promise<{ host: string; models: OllamaModel[] } | null> {
  const tries = candidates(configured, seen).map(async (host) => ({ host, models: await listModels(host, 2000) }));
  const settled = await Promise.allSettled(tries);
  for (const result of settled) if (result.status === "fulfilled") return result.value;
  return null;
}

/** Prefer a mid-sized general model: big enough to follow the brief, small enough to answer in seconds. */
export function pickModel(models: OllamaModel[]): string {
  const usable = models.filter(canChat);
  const score = (m: OllamaModel): number => {
    const gb = m.size / 1e9;
    let s = gb >= 3 && gb <= 12 ? 3 : gb > 12 && gb <= 24 ? 2 : gb >= 1.5 ? 1 : 0;
    if (/qwen|gemma|llama|mistral|phi|gpt-oss/i.test(m.name)) s += 0.5;
    return s;
  };
  return usable.sort((a, b) => score(b) - score(a))[0]?.name ?? "";
}

export interface ChatMessage { role: "system" | "user" | "assistant"; content: string }

/**
 * Some local models "think" before they answer. For filling in a form that is
 * minutes of waiting for nothing, so they are asked not to — but the request
 * may only say so to a model that can think, or Ollama refuses it.
 */
const thinkers = new Map<string, boolean>();
async function canThink(base: string, model: string): Promise<boolean> {
  const key = `${base}|${model}`;
  const known = thinkers.get(key);
  if (known !== undefined) return known;
  let thinks = false;
  try {
    const response = await fetch(`${base}/api/show`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(4000),
    });
    const data = (await response.json().catch(() => null)) as { capabilities?: unknown } | null;
    thinks = Array.isArray(data?.capabilities) && data.capabilities.includes("thinking");
  } catch {
    thinks = false;
  }
  thinkers.set(key, thinks);
  return thinks;
}

export async function chatJson(host: string, model: string, messages: ChatMessage[], schema: object, signal?: AbortSignal): Promise<unknown> {
  const base = clean(host);
  const timeout = AbortSignal.timeout(240_000);
  const quiet = (await canThink(base, model)) ? { think: false } : {};
  let response: Response;
  try {
    response = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages, stream: false, format: schema, keep_alive: "15m", ...quiet, options: { temperature: 0.5, num_ctx: 8192, num_predict: 2200 } }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    if ((error as Error).name === "TimeoutError") throw new AiError(`${model} took more than four minutes. Try a smaller model.`);
    if ((error as Error).name === "AbortError") throw new AiError("Cancelled.");
    throw new AiError(`Lost the connection to Ollama at ${base}.`);
  }
  const data = (await response.json().catch(() => null)) as { message?: { content?: string }; error?: string } | null;
  if (!response.ok || !data) throw new AiError(data?.error ? `Ollama: ${data.error}` : `Ollama answered with HTTP ${response.status}.`);
  const text = data.message?.content ?? "";
  try {
    return JSON.parse(text);
  } catch {
    if ((data as { done_reason?: string }).done_reason === "length") throw new AiError(`${model} wrote more than a move needs and was cut off. Ask for something shorter, or pick a larger model.`);
    throw new AiError(`${model} did not answer in the form it was asked for. Try again, or pick a larger model.`);
  }
}
