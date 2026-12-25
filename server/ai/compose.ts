// "Make the duck do a little dance": a request in plain words becomes a move
// that has already been tried in the simulator.
//
//   1. the model writes a move from the brief
//   2. the move is made safe (every number clamped, unknown things dropped)
//   3. the lab duck plays it and measures what really happened
//   4. if it fell, did nothing, or the request named a distance or an angle,
//      the model sees the measurements and gets one chance to correct it
//
// With AI switched off, the same box searches the moves you already have.
import type { Footwear } from "../../shared/robot/spec.ts";
import type { MoveReport } from "../../shared/moves/rollout.ts";
import { MoveError, sanitizeMove, type Move } from "../../shared/moves/schema.ts";
import type { Lab } from "../lab.ts";
import type { Store } from "../store.ts";
import { brief, draftSchema, draftToMove, moveToDraftSteps, reportForModel, request, tidyDraft, type Draft } from "./brief.ts";
import { askJson, type ClaudeTurn } from "./claude.ts";
import { AiError, chatJson, type ChatMessage } from "./ollama.ts";

export interface Composed {
  move: Move;
  report: MoveReport;
  /** What the model said about its move. */
  say: string;
  provider: "ollama" | "claude" | "off";
  model: string;
  /** How many times the model was asked (2 when it corrected itself). */
  rounds: number;
  seconds: number;
}

export interface ComposeInput {
  prompt: string;
  footwear: Footwear;
  /** A move to change, instead of starting from nothing. */
  base?: Move;
}

/** Requests that name something measurable are always checked against the simulator's numbers. */
const MEASURABLE = /\d|\b(square|circle|triangle|figure|loop|back to|return|half turn|full turn|quarter|u-turn|spin around|turn around|turn back|about[- ]face|twice|metre|meter|degree|where (?:it|you) started)\b/i;

const badness = (report: MoveReport): number => (report.fell ? 100 : 0) + (report.ok ? 0 : 10) + report.warnings.length;

/**
 * A small local model, left to itself, can keep adding steps until it runs out
 * of room, which is minutes of waiting for a move nobody wanted. Its form
 * holds twelve steps at most (a step is about 150 tokens the way it is asked
 * for); a longer dance is built in the editor.
 */
const LOCAL_STEPS = 12;
function shortForm(schema: object): object {
  const form = structuredClone(schema) as { properties?: { steps?: Record<string, unknown> } };
  if (form.properties?.steps) Object.assign(form.properties.steps, { minItems: 1, maxItems: LOCAL_STEPS });
  return form;
}

async function ask(store: Store, system: string, turns: ClaudeTurn[], schema: object, signal?: AbortSignal): Promise<Draft> {
  const { provider, ollamaHost, ollamaModel, claudeModel } = store.settings.ai;
  let raw: unknown;
  if (provider === "claude") {
    raw = await askJson(store.secrets.claudeKey, claudeModel, system, turns, schema, signal);
  } else {
    if (!ollamaModel) throw new AiError("Pick a local model on the AI page first.");
    const messages: ChatMessage[] = [{ role: "system", content: system }, ...turns];
    raw = await chatJson(ollamaHost, ollamaModel, messages, shortForm(schema), signal);
  }
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as Draft).steps)) throw new AiError("The model answered, but not with a move. Try again.");
  return raw as Draft;
}

export async function compose(store: Store, lab: Lab, input: ComposeInput, signal?: AbortSignal): Promise<Composed> {
  const began = Date.now();
  const prompt = input.prompt.trim().slice(0, 600);
  if (!prompt) throw new AiError("Say what the duck should do.");
  const { provider } = store.settings.ai;
  if (provider === "off") return offline(store, lab, prompt, input.footwear, began);

  const system = brief(input.footwear);
  const schema = draftSchema(input.footwear);
  const turns: ClaudeTurn[] = [{ role: "user", content: request(prompt, input.footwear, input.base) }];
  const model = provider === "claude" ? store.settings.ai.claudeModel : store.settings.ai.ollamaModel;

  const build = (draft: Draft): Move => {
    try {
      return sanitizeMove(draftToMove(draft, input.footwear), { author: "ai", prompt, footwear: input.footwear, name: input.base?.name });
    } catch (error) {
      if (error instanceof MoveError) throw new AiError(`The model's move could not be used: ${error.message}`);
      throw error;
    }
  };

  let draft = tidyDraft(await ask(store, system, turns, schema, signal), prompt);
  let move = build(draft);
  let report = await lab.simulate(move, input.footwear);
  let rounds = 1;

  if (badness(report) > 0 || MEASURABLE.test(prompt)) {
    turns.push({ role: "assistant", content: JSON.stringify({ ...draft, steps: moveToDraftSteps(move.steps) }) });
    turns.push({ role: "user", content: reportForModel(move, report) });
    try {
      const second = tidyDraft(await ask(store, system, turns, schema, signal), prompt);
      const secondMove = build(second);
      const secondReport = await lab.simulate(secondMove, input.footwear);
      rounds = 2;
      // Keep the correction unless it made things worse.
      if (badness(secondReport) <= badness(report)) {
        draft = second;
        move = secondMove;
        report = secondReport;
      }
    } catch (error) {
      // A failed second opinion does not throw away a usable first one.
      if ((error as Error).message === "Cancelled.") throw error;
    }
  }

  if (input.base) {
    move.id = input.base.id.startsWith("builtin-") ? move.id : input.base.id;
    move.gallery = input.base.gallery === "starter" ? move.gallery : input.base.gallery;
  }
  return { move, report, say: String(draft.say ?? "").slice(0, 400), provider, model, rounds, seconds: (Date.now() - began) / 1000 };
}

const words = (text: string): string[] => text.toLowerCase().match(/[a-z]{3,}/g) ?? [];

/** No AI: find the saved move whose name, description and tags best match the words typed. */
async function offline(store: Store, lab: Lab, prompt: string, footwear: Footwear, began: number): Promise<Composed> {
  const asked = new Set(words(prompt));
  let best: { move: Move; score: number } | null = null;
  for (const move of store.moves()) {
    if (move.footwear !== "any" && move.footwear !== footwear) continue;
    const name = new Set(words(move.name)), rest = new Set([...words(move.description), ...move.tags.flatMap(words)]);
    let score = 0;
    for (const word of asked) score += name.has(word) ? 3 : rest.has(word) ? 1 : 0;
    if (score > 0 && (!best || score > best.score)) best = { move, score };
  }
  if (!best) throw new AiError("AI is switched off, and none of your saved moves matches those words. Turn on a local model or Claude on the AI page to have new moves written for you.");
  const report = store.report(best.move, footwear) ?? (await lab.simulate(best.move, footwear));
  return {
    move: best.move,
    report,
    say: `AI is switched off, so nothing new was written — this is the closest move you already have: “${best.move.name}”.`,
    provider: "off",
    model: "",
    rounds: 0,
    seconds: (Date.now() - began) / 1000,
  };
}
