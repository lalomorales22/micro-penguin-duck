// Where you are in the app, and what is open.
import type { Composed } from "../../server/ai/compose.ts";
import type { Move, MoveStep } from "../../shared/moves/schema.ts";

export type Page = "play" | "moves" | "train" | "duck" | "ai";

export interface Draft {
  id?: string;
  name: string;
  description: string;
  footwear: Move["footwear"];
  gallery: string;
  steps: MoveStep[];
  author: Move["author"];
  prompt?: string;
  tags: string[];
}

class Ui {
  page = $state<Page>((["play", "moves", "train", "duck", "ai"] as const).find((p) => location.hash === `#${p}`) ?? "play");
  /** The move being edited, when the editor is open. */
  draft = $state<Draft | null>(null);
  /** The move whose details are open. */
  open = $state<string | null>(null);
  /** What the AI just made, waiting for a decision. */
  proposal = $state<Composed | null>(null);
  /** Which gallery the Moves page shows ("all" for every move). */
  gallery = $state("all");

  go(page: Page): void {
    this.page = page;
    history.replaceState(null, "", `#${page}`);
  }

  edit(move: Partial<Move> & { steps: MoveStep[] }, footwear: Move["footwear"] = "any"): void {
    this.draft = {
      id: move.id,
      name: move.name ?? "",
      description: move.description ?? "",
      footwear: move.footwear ?? footwear,
      gallery: move.gallery && move.gallery !== "starter" ? move.gallery : "mine",
      steps: structuredClone($state.snapshot(move.steps) as MoveStep[]),
      author: move.author === "ai" ? "ai" : "you",
      prompt: move.prompt,
      tags: [...(move.tags ?? [])],
    };
    this.open = null;
    this.proposal = null;
    this.go("moves");
  }
}

export const ui = new Ui();
