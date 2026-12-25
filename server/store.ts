// Everything the app remembers lives in one folder of plain JSON files:
//
//   data/moves/<id>.json   one file per move you made
//   data/galleries.json    your galleries
//   data/settings.json     choices (AI provider, footwear, last duck)
//   data/secrets.json      keys (Claude key, duck setup codes, phone access code) — never sent to a browser
//   data/reports.json      what the simulator measured for each move
//   data/policies/         policies you imported
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BUILTIN_MOVES } from "../shared/moves/builtin.ts";
import type { MoveReport } from "../shared/moves/rollout.ts";
import { MY_GALLERY, MoveError, STARTER_GALLERY, sanitizeMove, type Move } from "../shared/moves/schema.ts";
import type { Footwear } from "../shared/robot/spec.ts";

export interface Gallery {
  id: string;
  name: string;
  /** Starter moves cannot be edited or deleted. */
  locked: boolean;
}

export type AiProvider = "ollama" | "claude" | "off";

export interface Settings {
  ai: {
    provider: AiProvider;
    ollamaHost: string;
    /** Addresses where Ollama has answered before, newest first: "Find it for me" tries them all. */
    ollamaSeen: string[];
    ollamaModel: string;
    claudeModel: string;
  };
  footwear: Footwear;
  playground: string;
  /** The last duck connected to, so the Duck page can offer it again. */
  duck: { host: string; name: string } | null;
  /** The duck this app was last put on ("Flash now"): where its own copy answers. */
  companion: { host: string; url: string; version: string } | null;
  /** Identity keys of ducks logged in to before, by address, to notice when one changes. */
  knownDucks: Record<string, string>;
  /** Your networks the simulator runs in place of the official ones (ids on the shelf). */
  brainsInUse: string[];
}

export interface Secrets {
  /** What a phone types (or scans) once to use the app from another device. */
  accessCode: string;
  claudeKey: string;
  /** Setup codes by duck host. */
  setupCodes: Record<string, string>;
}

const DEFAULT_SETTINGS: Settings = {
  ai: { provider: "ollama", ollamaHost: process.env.OLLAMA_HOST?.trim() || "http://127.0.0.1:11434", ollamaSeen: [], ollamaModel: "", claudeModel: "claude-opus-5-6" },
  footwear: "feet",
  playground: "open",
  duck: null,
  companion: null,
  knownDucks: {},
  brainsInUse: [],
};

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function newAccessCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4)}`;
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** Write a file so that a crash mid-write cannot leave half of it behind. */
function writeFile(file: string, text: string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, mode === undefined ? undefined : { mode });
  fs.renameSync(temp, file);
}

const reportKey = (move: Move, footwear: Footwear): string => `${move.id}|${footwear}|${JSON.stringify(move.steps)}`;

export class StoreError extends Error {}

export class Store {
  readonly dir: string;
  settings: Settings;
  secrets: Secrets;

  readonly #moves = new Map<string, Move>();
  #galleries: Gallery[];
  readonly #reports: Map<string, MoveReport>;

  constructor(dir: string) {
    this.dir = dir;
    fs.mkdirSync(path.join(dir, "moves"), { recursive: true });
    fs.mkdirSync(path.join(dir, "policies"), { recursive: true });
    const saved = readJson<Partial<Settings>>(this.#file("settings.json"), {});
    const seen = Array.isArray(saved.ai?.ollamaSeen) ? saved.ai.ollamaSeen.filter((host) => typeof host === "string").slice(0, 6) : [];
    this.settings = { ...DEFAULT_SETTINGS, ...saved, ai: { ...DEFAULT_SETTINGS.ai, ...saved.ai, ollamaSeen: seen }, knownDucks: { ...saved.knownDucks }, brainsInUse: Array.isArray(saved.brainsInUse) ? saved.brainsInUse.filter((id) => typeof id === "string") : [] };
    const secrets = readJson<Partial<Secrets>>(this.#file("secrets.json"), {});
    this.secrets = { accessCode: secrets.accessCode || newAccessCode(), claudeKey: secrets.claudeKey ?? "", setupCodes: secrets.setupCodes ?? {} };
    if (!secrets.accessCode) this.saveSecrets();

    const galleries = readJson<Gallery[]>(this.#file("galleries.json"), []).filter((g) => g && typeof g.id === "string" && g.id !== STARTER_GALLERY);
    if (!galleries.some((g) => g.id === MY_GALLERY)) galleries.unshift({ id: MY_GALLERY, name: "My moves", locked: false });
    this.#galleries = galleries.map((g) => ({ id: g.id, name: String(g.name).slice(0, 40), locked: false }));

    for (const name of fs.readdirSync(path.join(dir, "moves"))) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = readJson<unknown>(path.join(dir, "moves", name), null);
        const move = sanitizeMove(raw, { id: name.slice(0, -5) });
        move.updatedAt = (raw as { updatedAt?: string })?.updatedAt ?? move.updatedAt;
        if (!this.#galleries.some((g) => g.id === move.gallery)) move.gallery = MY_GALLERY;
        this.#moves.set(move.id, move);
      } catch {
        // A file that is not a move is left alone and not listed.
      }
    }
    this.#reports = new Map(Object.entries(readJson<Record<string, MoveReport>>(this.#file("reports.json"), {})));
  }

  #file(name: string): string {
    return path.join(this.dir, name);
  }

  saveSettings(): void {
    writeFile(this.#file("settings.json"), JSON.stringify(this.settings, null, 2) + "\n");
  }

  saveSecrets(): void {
    writeFile(this.#file("secrets.json"), JSON.stringify(this.secrets, null, 2) + "\n", 0o600);
  }

  galleries(): Gallery[] {
    return [...this.#galleries, { id: STARTER_GALLERY, name: "Starter moves", locked: true }];
  }

  moves(): Move[] {
    const mine = [...this.#moves.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return [...mine, ...BUILTIN_MOVES];
  }

  move(id: string): Move | undefined {
    return this.#moves.get(id) ?? BUILTIN_MOVES.find((m) => m.id === id);
  }

  /** Create or replace one of your moves. Starter moves are saved as a copy. */
  saveMove(input: unknown): Move {
    const raw = (input ?? {}) as { id?: unknown };
    const existing = typeof raw.id === "string" ? this.#moves.get(raw.id) : undefined;
    const builtin = typeof raw.id === "string" && raw.id.startsWith("builtin-");
    const move = sanitizeMove(builtin ? { ...(input as object), id: undefined, author: "you", gallery: MY_GALLERY } : input, {
      createdAt: existing?.createdAt,
      author: existing?.author,
    });
    if (move.author === "built-in") move.author = "you";
    if (move.id.startsWith("builtin-")) throw new StoreError("That name is reserved for the starter moves.");
    if (move.gallery === STARTER_GALLERY || !this.#galleries.some((g) => g.id === move.gallery)) move.gallery = MY_GALLERY;
    this.#moves.set(move.id, move);
    writeFile(path.join(this.dir, "moves", `${move.id}.json`), JSON.stringify(move, null, 2) + "\n");
    return move;
  }

  deleteMove(id: string): void {
    if (id.startsWith("builtin-")) throw new StoreError("Starter moves cannot be deleted.");
    if (!this.#moves.delete(id)) throw new StoreError("There is no move with that id.");
    fs.rmSync(path.join(this.dir, "moves", `${id}.json`), { force: true });
  }

  addGallery(name: unknown): Gallery {
    const clean = typeof name === "string" ? name.trim().slice(0, 40) : "";
    if (!clean) throw new StoreError("Give the gallery a name.");
    const base = clean.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "gallery";
    let id = base;
    for (let n = 2; id === STARTER_GALLERY || this.#galleries.some((g) => g.id === id); n++) id = `${base}-${n}`;
    const gallery: Gallery = { id, name: clean, locked: false };
    this.#galleries.push(gallery);
    this.#saveGalleries();
    return gallery;
  }

  renameGallery(id: string, name: unknown): Gallery {
    const gallery = this.#galleries.find((g) => g.id === id);
    const clean = typeof name === "string" ? name.trim().slice(0, 40) : "";
    if (!gallery) throw new StoreError("There is no gallery with that id.");
    if (!clean) throw new StoreError("Give the gallery a name.");
    gallery.name = clean;
    this.#saveGalleries();
    return gallery;
  }

  /** Delete a gallery; its moves go back to "My moves". */
  deleteGallery(id: string): void {
    if (id === MY_GALLERY || id === STARTER_GALLERY) throw new StoreError("That gallery cannot be deleted.");
    if (!this.#galleries.some((g) => g.id === id)) throw new StoreError("There is no gallery with that id.");
    this.#galleries = this.#galleries.filter((g) => g.id !== id);
    for (const move of this.#moves.values()) {
      if (move.gallery !== id) continue;
      move.gallery = MY_GALLERY;
      writeFile(path.join(this.dir, "moves", `${move.id}.json`), JSON.stringify(move, null, 2) + "\n");
    }
    this.#saveGalleries();
  }

  #saveGalleries(): void {
    writeFile(this.#file("galleries.json"), JSON.stringify(this.#galleries, null, 2) + "\n");
  }

  report(move: Move, footwear: Footwear): MoveReport | undefined {
    return this.#reports.get(reportKey(move, footwear));
  }

  saveReport(move: Move, footwear: Footwear, report: MoveReport): void {
    this.#reports.set(reportKey(move, footwear), report);
    // Keep the file from growing without bound: drafts come and go.
    if (this.#reports.size > 400) {
      for (const key of [...this.#reports.keys()].slice(0, this.#reports.size - 300)) this.#reports.delete(key);
    }
    writeFile(this.#file("reports.json"), JSON.stringify(Object.fromEntries(this.#reports)) + "\n");
  }
}

export { MoveError };
