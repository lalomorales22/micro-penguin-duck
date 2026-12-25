// Claude, through the official SDK. The key never leaves this server: it is
// read from the app's own secrets file, or — when none was entered — from the
// places the SDK looks by itself (ANTHROPIC_API_KEY, or an `ant auth login`
// sign-in on this computer).
import Anthropic from "@anthropic-ai/sdk";
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { AiError } from "./ollama.ts";

export const CLAUDE_MODELS: readonly { id: string; label: string; about: string }[] = [
  { id: "claude-opus-5-6", label: "Claude Opus 5.6", about: "The default: careful and quick enough for choreography." },
  { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", about: "Faster and cheaper." },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", about: "The fastest and cheapest." },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", about: "The most capable; slower and pricier." },
];

export const DEFAULT_CLAUDE_MODEL = "claude-opus-5-6";

const known = (model: string): string => (CLAUDE_MODELS.some((m) => m.id === model) ? model : DEFAULT_CLAUDE_MODEL);

function client(key: string): Anthropic {
  try {
    return key ? new Anthropic({ apiKey: key }) : new Anthropic();
  } catch {
    throw new AiError("Claude is not set up yet: add an API key on the AI page, or sign in with `ant auth login` on this computer.");
  }
}

function explain(error: unknown): AiError {
  if (error instanceof AiError) return error;
  if (error instanceof Anthropic.AuthenticationError) return new AiError("Claude did not accept the key. Check it on the AI page.");
  if (error instanceof Anthropic.PermissionDeniedError) return new AiError("This Claude account may not use that model. Pick another on the AI page.");
  if (error instanceof Anthropic.NotFoundError) return new AiError("Claude does not know that model. Pick another on the AI page.");
  if (error instanceof Anthropic.RateLimitError) return new AiError("Claude is rate-limiting this account. Wait a moment and try again.");
  if (error instanceof Anthropic.BadRequestError) return new AiError(`Claude refused the request: ${error.message}`);
  if (error instanceof Anthropic.APIConnectionTimeoutError) return new AiError("Claude took too long to answer. Try again.");
  if (error instanceof Anthropic.APIConnectionError) return new AiError("Could not reach Claude. Is this computer online?");
  if (error instanceof Anthropic.APIError) return new AiError(`Claude answered with an error (${error.status ?? "no status"}): ${error.message}`);
  if (error instanceof Anthropic.AnthropicError) return new AiError("Claude is not set up yet: add an API key on the AI page, or sign in with `ant auth login` on this computer.");
  return new AiError((error as Error)?.message ?? "Something went wrong talking to Claude.");
}

/** A free call that proves the credentials work and the model exists. */
export async function check(key: string, model: string): Promise<{ model: string; name: string }> {
  try {
    const info = await client(key).models.retrieve(known(model), {}, { timeout: 15_000 });
    return { model: info.id, name: info.display_name };
  } catch (error) {
    throw explain(error);
  }
}

export interface ClaudeTurn { role: "user" | "assistant"; content: string }

/**
 * Ask for an answer in a JSON shape. Structured outputs hold the reply to the
 * schema; a reply that stopped for any reason other than a normal end is
 * thrown away rather than half-trusted.
 */
export async function askJson(key: string, model: string, system: string, turns: ClaudeTurn[], schema: object, signal?: AbortSignal): Promise<unknown> {
  const id = known(model);
  // Server-side fallback lets another Claude model finish the request if a
  // safety classifier declines it. Haiku has no server-side fallback.
  const withFallback = id !== "claude-haiku-5-5";
  try {
    const message = await client(key).beta.messages.parse(
      {
        model: id,
        max_tokens: 16000,
        system,
        messages: turns,
        output_config: {
          effort: "medium",
          format: betaJSONSchemaOutputFormat(schema as { type: "object" }),
        },
        ...(withFallback ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
      },
      { signal, timeout: 180_000 },
    );
    if (message.stop_reason === "refusal") throw new AiError("Claude declined that request. Try wording it differently.");
    if (message.stop_reason === "max_tokens") throw new AiError("Claude's answer was cut off. Ask for a shorter move.");
    if (message.stop_reason !== "end_turn") throw new AiError("Claude's answer did not come back in the form it was asked for. Try again.");
    if (message.parsed_output === null || message.parsed_output === undefined) throw new AiError("Claude came back with an empty answer. Try again.");
    return message.parsed_output;
  } catch (error) {
    if (error instanceof SyntaxError) throw new AiError("Claude's answer did not come back in the form it was asked for. Try again.");
    throw explain(error);
  }
}
