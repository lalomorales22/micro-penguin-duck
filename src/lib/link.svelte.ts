// The app's live state on this screen: the connection to the server, what the
// duck is doing, your moves and your settings. Every page reads from here.
import type { Composed } from "../../server/ai/compose.ts";
import type { Goal, PracticeState } from "../../server/coach.ts";
import type { DuckBrainsState } from "../../server/robot/brains.ts";
import type { FlashState } from "../../server/robot/flash.ts";
import type { BrainResult } from "../../server/robot/robotd.ts";
import type { PolicyInfo } from "../../server/train/policies.ts";
import type { RlJob } from "../../server/train/rl.ts";
import type { BrainsView, HubAnswer, HubFound, RlView } from "../../server/train/routes.ts";
import type { DuckLinkState } from "../../server/robot/link.ts";
import type { WifiAction, WifiResult } from "../../server/robot/wifi.ts";
import type { StageScene, StageState } from "../../server/stage-base.ts";
import type { Gallery } from "../../server/store.ts";
import type { DoResult } from "../../shared/link/driver.ts";
import type { MoveReport } from "../../shared/moves/rollout.ts";
import type { Move, MoveStep } from "../../shared/moves/schema.ts";
import type { Footwear } from "../../shared/robot/spec.ts";
import { ApiError, api, dated, upload, type Dated } from "./api.ts";

export interface PublicSettings {
  ai: { provider: "ollama" | "claude" | "off"; ollamaHost: string; ollamaModel: string; claudeModel: string; claudeKeySet: boolean };
  footwear: Footwear;
  playground: string;
  duck: { host: string; name: string } | null;
  /** The duck this app was last put on, and where its own copy answers. */
  companion: { host: string; url: string; version: string } | null;
}

/** "Flash now": the job on the duck, and the copy of the app built for it. */
export type FlashView = FlashState & { build: { running: boolean; log: string[]; problem: string | null } };

/** Where to find the duck, and how to log in when it is not the stock login. */
export interface FlashRequest {
  host: string;
  port?: number;
  user?: string;
  password?: string;
  keep?: boolean;
  pauseUpdates?: boolean;
  acceptNewKey?: boolean;
  keepMoves?: boolean;
}

export interface Boot {
  version: string;
  local: boolean;
  settings: PublicSettings;
  moves: Move[];
  galleries: Gallery[];
  reports: Record<string, MoveReport>;
  playgrounds: { id: string; label: string }[];
  skills: { name: string; label: string; modes: string[]; about: string }[];
  sounds: string[];
  claudeModels: { id: string; label: string; about: string }[];
  scene: StageScene;
  state: StageState;
  practice: PracticeState | null;
  duck: DuckLinkState;
  flash: FlashView | null;
  /** The shelf of networks; null in the duck's own copy, which has no shelf. */
  brains: BrainsView | null;
  /** This is the copy of the app that runs on the duck itself: no simulator, no AI. */
  onboard: boolean;
  phone: { code: string; urls: string[] } | null;
}

export interface Note { id: number; kind: "info" | "warn" | "done"; text: string }

type Reply = { ok?: boolean; reason?: string } & Record<string, unknown>;

class Link {
  /** "locked": this device still has to type the code shown on the computer. */
  phase = $state<"starting" | "locked" | "ready" | "lost">("starting");
  online = $state(false);
  boot = $state<Boot | null>(null);
  state = $state<StageState | null>(null);
  scene = $state<StageScene | null>(null);
  moves = $state<Move[]>([]);
  galleries = $state<Gallery[]>([]);
  reports = $state<Record<string, MoveReport>>({});
  settings = $state<PublicSettings | null>(null);
  notes = $state<Note[]>([]);
  /** The practice session on the Train page, running or finished. */
  practice = $state<PracticeState | null>(null);
  /** Which duck is on stage, and a stock duck reached over Wi-Fi. */
  duck = $state<DuckLinkState | null>(null);
  /** "Flash now": what is happening on the duck. */
  flash = $state<FlashView | null>(null);
  /** The shelf of networks: the official ones and yours. */
  brains = $state<BrainsView | null>(null);
  /** What this app has put on the duck on stage. Loaded when a page asks. */
  onDuck = $state<DuckBrainsState | null>(null);
  /** The trainer: whether it is installed, what it can teach, and its jobs. Loaded when the Train page asks. */
  rl = $state<RlView | null>(null);
  /** Extra messages other parts of the app listen for (training logs, the duck's link…). */
  readonly listeners = new Set<(message: Record<string, unknown>) => void>();
  /** The 3D view takes pose frames straight from the socket. */
  onFrame: ((frame: Float32Array) => void) | null = null;

  #socket: WebSocket | null = null;
  #nextId = 1;
  #waiting = new Map<number, (reply: Reply) => void>();
  #noteId = 1;
  #retry = 0;
  /** The number of the newest push taken in, by kind of news. */
  #newest: Record<string, number> = {};

  async start(): Promise<void> {
    try {
      const hello = await api<{ locked: boolean }>("GET", "/api/hello");
      if (hello.locked) {
        this.phase = "locked";
        return;
      }
      await this.#load();
    } catch {
      this.phase = "lost";
      setTimeout(() => void this.start(), 2000);
    }
  }

  async unlock(code: string): Promise<void> {
    await api("POST", "/api/unlock", { code });
    await this.#load();
  }

  async #load(): Promise<void> {
    const boot = await api<Boot>("GET", "/api/boot");
    this.boot = boot;
    this.moves = boot.moves;
    this.galleries = boot.galleries;
    this.reports = boot.reports;
    this.settings = boot.settings;
    this.scene = boot.scene;
    this.state = boot.state;
    this.practice = boot.practice;
    this.duck = boot.duck;
    this.flash = boot.flash;
    this.brains = boot.brains;
    this.phase = "ready";
    this.#connect();
  }

  #connect(): void {
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    this.#socket = socket;
    socket.onopen = () => {
      this.online = true;
      this.#retry = 0;
    };
    socket.onmessage = (event) => {
      if (typeof event.data !== "string") {
        this.onFrame?.(new Float32Array(event.data as ArrayBuffer));
        return;
      }
      const message = JSON.parse(event.data) as Record<string, unknown> & { type: string };
      if (typeof message.seq === "number") this.#newest[message.type] = message.seq;
      switch (message.type) {
        case "state":
          this.state = message.state as StageState;
          break;
        case "scene":
          this.scene = message.scene as StageScene;
          break;
        case "note":
          this.note((message.note as Note).kind, (message.note as Note).text);
          break;
        case "library":
          this.moves = message.moves as Move[];
          this.galleries = message.galleries as Gallery[];
          this.reports = message.reports as Record<string, MoveReport>;
          break;
        case "settings":
          this.settings = message.settings as PublicSettings;
          break;
        case "practice":
          this.practice = message.practice as PracticeState;
          break;
        case "duck":
          this.duck = message.duck as DuckLinkState;
          break;
        case "flash":
          this.flash = message.flash as FlashView | null;
          break;
        case "brains":
          this.brains = message.brains as BrainsView;
          break;
        case "job": {
          // One of the trainer's jobs moved on: put it in its place in the list.
          const job = message.job as RlJob;
          if (this.rl) this.rl = { ...this.rl, jobs: [job, ...this.rl.jobs.filter((other) => other.id !== job.id)].sort((a, b) => b.startedAt.localeCompare(a.startedAt)) };
          if (job.state !== "running") void this.loadRl().catch(() => undefined);
          break;
        }
        case "reply": {
          const resolve = this.#waiting.get(message.id as number);
          this.#waiting.delete(message.id as number);
          resolve?.(message.result as Reply);
          break;
        }
        default:
          for (const listener of this.listeners) listener(message);
      }
    };
    socket.onclose = () => {
      this.online = false;
      this.#newest = {};
      for (const resolve of this.#waiting.values()) resolve({ ok: false, reason: "The connection dropped." });
      this.#waiting.clear();
      if (this.#socket !== socket) return;
      this.#retry = Math.min(this.#retry + 1, 6);
      setTimeout(() => {
        // The server may have restarted: fetch everything again, then reconnect.
        api<Boot>("GET", "/api/boot")
          .then((boot) => {
            this.boot = boot;
            this.moves = boot.moves;
            this.galleries = boot.galleries;
            this.reports = boot.reports;
            this.settings = boot.settings;
            this.scene = boot.scene;
            this.practice = boot.practice;
            this.duck = boot.duck;
            this.flash = boot.flash;
            this.brains = boot.brains;
            this.#connect();
          })
          .catch((error) => {
            if (error instanceof ApiError && error.status === 401) this.phase = "locked";
            else socket.onclose?.(new CloseEvent("close"));
          });
      }, 400 * this.#retry);
    };
  }

  /** Fire-and-forget: sticks, sliders. */
  send(op: string, payload: Record<string, unknown> = {}): void {
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify({ op, ...payload }));
  }

  /** Ask for something and wait for the answer. */
  ask<T extends Reply = Reply>(op: string, payload: Record<string, unknown> = {}): Promise<T> {
    return new Promise((resolve) => {
      if (this.#socket?.readyState !== WebSocket.OPEN) return resolve({ ok: false, reason: "Not connected to the app's server." } as T);
      const id = this.#nextId++;
      this.#waiting.set(id, resolve as (reply: Reply) => void);
      this.#socket.send(JSON.stringify({ op, id, ...payload }));
      setTimeout(() => {
        if (this.#waiting.delete(id)) resolve({ ok: false, reason: "The app took too long to answer." } as T);
      }, 20_000);
    });
  }

  note(kind: Note["kind"], text: string): void {
    const note = { id: this.#noteId++, kind, text };
    this.notes = [...this.notes.slice(-2), note];
    setTimeout(() => {
      this.notes = this.notes.filter((n) => n.id !== note.id);
    }, kind === "warn" ? 6500 : 3500);
  }

  dismiss(id: number): void {
    this.notes = this.notes.filter((n) => n.id !== id);
  }

  // ---- things pages do --------------------------------------------------------

  get footwear(): Footwear {
    return this.state?.footwear ?? "feet";
  }

  report(move: Move, footwear: Footwear = this.footwear): MoveReport | undefined {
    const wanted = move.footwear === "any" ? footwear : move.footwear;
    return this.reports[`${move.id}|${wanted}`];
  }

  async skill(name: string): Promise<void> {
    const result = (await this.ask("skill", { name })) as unknown as DoResult;
    if (!result.ok) this.note("warn", sentence(result.reason));
  }

  async play(move: Move | string): Promise<boolean> {
    const result = await this.ask("play", typeof move === "string" ? { moveId: move } : { move });
    if (!result.ok) this.note("warn", sentence(result.reason ?? "That move could not be played."));
    return result.ok === true;
  }

  /** Wait until the duck is standing and listening (after waking up, or a change of footwear). */
  async whenReady(limitMs = 8000): Promise<boolean> {
    const until = Date.now() + limitMs;
    while (Date.now() < until) {
      if (this.state?.ready && !this.state.loading) return true;
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return false;
  }

  /**
   * Play a move the easy way: a simulated duck changes its footwear by itself
   * when the move needs the other kind. A real duck is never assumed to have.
   */
  async perform(move: Move): Promise<boolean> {
    const state = this.state;
    if (state?.source === "sim" && move.footwear !== "any" && move.footwear !== state.footwear) {
      this.note("info", move.footwear === "wheels" ? `Wheels on for “${move.name}”.` : `Wheels off for “${move.name}”.`);
      await this.arrange({ footwear: move.footwear });
      await this.whenReady();
    }
    const known = this.moves.find((m) => m.id === move.id);
    return this.play(known && known.updatedAt === move.updatedAt ? move.id : move);
  }

  async addGallery(name: string): Promise<Gallery> {
    return (await api<{ gallery: Gallery }>("POST", "/api/galleries", { name })).gallery;
  }

  async renameGallery(id: string, name: string): Promise<void> {
    await api("PATCH", `/api/galleries/${encodeURIComponent(id)}`, { name });
  }

  async deleteGallery(id: string): Promise<void> {
    await api("DELETE", `/api/galleries/${encodeURIComponent(id)}`);
  }

  async arrange(change: { footwear?: Footwear; playground?: string }): Promise<void> {
    await this.ask("arrange", change);
  }

  async saveMove(move: Partial<Move> & { steps: MoveStep[] }): Promise<Move> {
    const { move: saved } = await api<{ move: Move }>("POST", "/api/moves", { move });
    return saved;
  }

  async deleteMove(id: string): Promise<void> {
    await api("DELETE", `/api/moves/${encodeURIComponent(id)}`);
  }

  async simulate(move: unknown, footwear: Footwear): Promise<{ move: Move; report: MoveReport }> {
    return api("POST", "/api/simulate", { move, footwear });
  }

  async compose(prompt: string, footwear: Footwear, base?: Move, signal?: AbortSignal): Promise<Composed> {
    return api("POST", "/api/ai/compose", { prompt, footwear, base }, signal);
  }

  /**
   * Take in a reply that is also pushed to every screen as news of `kind`,
   * unless a push made after it has arrived already. The two travel separately
   * and can land in either order: without this, a check that fails at once
   * could be undone by its own slower "it has started" reply, and the page
   * would say "Checking…" for good.
   */
  #take<T>(kind: string, answer: Dated<T>, take: (reply: T) => void): T {
    if (answer.at >= (this.#newest[kind] ?? 0)) take(answer.reply);
    return answer.reply;
  }

  /** Let the simulated duck practise a move toward a goal. Progress arrives as it goes. */
  async practise(move: Move, footwear: Footwear, goal: Goal, rounds?: number): Promise<void> {
    this.#take("practice", await dated<{ practice: PracticeState }>("POST", "/api/practice", { move, footwear, goal, rounds }), (reply) => (this.practice = reply.practice));
  }

  async stopPractice(): Promise<void> {
    await api("POST", "/api/practice/stop", {});
  }

  // ---- the duck ---------------------------------------------------------------

  /** Put the practice duck on stage, or go back to the simulator. */
  async practiceDuck(on: boolean): Promise<void> {
    this.#take("duck", await dated<{ duck: DuckLinkState }>("POST", on ? "/api/duck/practice" : "/api/duck/disconnect", {}), (reply) => (this.duck = reply.duck));
  }

  async wifiConnect(host: string, code?: string): Promise<void> {
    this.#take("duck", await dated<{ duck: DuckLinkState }>("POST", "/api/duck/wifi", { host, code }), (reply) => (this.duck = reply.duck));
  }

  async wifiDisconnect(forget = false): Promise<void> {
    this.#take("duck", await dated<{ duck: DuckLinkState }>("POST", forget ? "/api/duck/forget" : "/api/duck/wifi/disconnect", {}), (reply) => (this.duck = reply.duck));
  }

  /** Press one of a Wi-Fi duck's buttons. A refusal shows as a note. */
  async wifiAct(action: WifiAction): Promise<boolean> {
    const { result } = this.#take("duck", await dated<{ result: WifiResult; duck: DuckLinkState }>("POST", "/api/duck/wifi/act", action), (reply) => (this.duck = reply.duck));
    if (!result.ok) this.note("warn", sentence(result.reason));
    return result.ok;
  }

  async flashBuild(): Promise<void> {
    this.#take("flash", await dated<{ flash: FlashView }>("POST", "/api/duck/flash/build", {}), (reply) => (this.flash = reply.flash));
  }

  /** Look at the duck without changing it. Answers with what an install would do. */
  async flashCheck(request: FlashRequest): Promise<string[]> {
    return this.#take("flash", await dated<{ flash: FlashView; plan: string[] }>("POST", "/api/duck/flash/check", request), (reply) => (this.flash = reply.flash)).plan;
  }

  async flashInstall(request: FlashRequest): Promise<void> {
    this.#take("flash", await dated<{ flash: FlashView }>("POST", "/api/duck/flash/install", request), (reply) => (this.flash = reply.flash));
  }

  async flashRemove(request: FlashRequest): Promise<void> {
    this.#take("flash", await dated<{ flash: FlashView }>("POST", "/api/duck/flash/remove", request), (reply) => (this.flash = reply.flash));
  }

  // ---- networks -----------------------------------------------------------------

  /** Put a network file on the shelf. */
  async addBrain(file: File, hint: { name?: string; mode?: string; duration?: string }): Promise<PolicyInfo> {
    return this.#take("brains", await upload<{ added: PolicyInfo; brains: BrainsView }>("/api/brains", { file: file.name, ...hint }, file), (reply) => (this.brains = reply.brains)).added;
  }

  /** Look for networks people have shared on Hugging Face. No words: the most liked ones. */
  findOnHub(words: string): Promise<HubFound> {
    return api<HubFound>("POST", "/api/hub/search", { q: words });
  }

  /**
   * Get a network from a Hugging Face repo onto the shelf. The answer is the
   * network, tried in the simulator, or a question its page leaves open.
   */
  async getFromHub(request: { repo: string; path?: string; job?: "skill" | "walk" | "pose"; seconds?: number; command?: number[]; mode?: "walk" | "roller"; name?: string }): Promise<HubAnswer> {
    return this.#take("brains", await dated<HubAnswer>("POST", "/api/hub/get", request), (reply) => {
      if ("brains" in reply) this.brains = reply.brains;
    });
  }

  async removeBrain(id: string): Promise<void> {
    this.#take("brains", await dated<{ brains: BrainsView }>("POST", "/api/brains/remove", { id }), (reply) => (this.brains = reply.brains));
  }

  /** Run one of your networks in the simulator in place of the official one, or stop. */
  async useBrain(id: string, on: boolean): Promise<void> {
    this.#take("brains", await dated<{ brains: BrainsView }>("POST", "/api/brains/use", { id, on }), (reply) => (this.brains = reply.brains));
  }

  /** Put one of your networks on a duck: the one on stage, or the one that has the app on it. */
  async sendBrain(id: string, to: "stage" | "companion"): Promise<{ result: BrainResult; state: DuckBrainsState; url?: string }> {
    const answer = await api<{ result: BrainResult; state: DuckBrainsState; url?: string }>("POST", "/api/brains/send", { id, to });
    if (to === "stage") this.onDuck = answer.state;
    return answer;
  }

  /** What the duck on stage runs, and which of it this app put there. */
  async loadDuckBrains(): Promise<void> {
    this.onDuck = await api<DuckBrainsState>("GET", "/api/duck/brains");
  }

  async removeDuckBrain(what: { slot?: string; skill?: string }): Promise<{ result: BrainResult; state: DuckBrainsState }> {
    const answer = await api<{ result: BrainResult; state: DuckBrainsState }>("POST", "/api/duck/brains/remove", what);
    this.onDuck = answer.state;
    return answer;
  }

  // ---- the trainer --------------------------------------------------------------

  /** The trainer's view from a reply. Its pushes are single jobs, and one that came before the first view had nowhere to go. */
  #takeRl<T>(answer: Dated<T>, view: (reply: T) => RlView): T {
    if (this.rl === null) this.rl = view(answer.reply);
    else this.#take("job", answer, (reply) => (this.rl = view(reply)));
    return answer.reply;
  }

  async loadRl(): Promise<void> {
    this.#takeRl(await dated<RlView>("GET", "/api/rl"), (reply) => reply);
  }

  /** Start one of the trainer's jobs. */
  async rlStart(what: "install" | "smoke" | "train" | "export", body: { task?: string; run?: string } = {}): Promise<RlJob> {
    return this.#takeRl(await dated<{ job: RlJob; rl: RlView }>("POST", `/api/rl/${what}`, body), (reply) => reply.rl).job;
  }

  async rlStop(id: string): Promise<void> {
    this.#takeRl(await dated<{ rl: RlView }>("POST", "/api/rl/stop", { id }), (reply) => reply.rl);
  }

  /** The words to type for a full run on rented GPUs. The app never runs them. */
  rlCloud(task: string): Promise<{ command: string; notes: string[] }> {
    return api("POST", "/api/rl/cloud", { task });
  }

  /** Copy your moves to the app on the duck. */
  async sendMoves(url?: string, code?: string): Promise<{ sent: number; added: number; skipped: string[]; url: string }> {
    return api("POST", "/api/duck/send", { url, code });
  }

  async saveSettings(change: { ai?: Partial<PublicSettings["ai"]>; claudeKey?: string | null }): Promise<void> {
    this.#take("settings", await dated<{ settings: PublicSettings }>("POST", "/api/settings", change), (reply) => (this.settings = reply.settings));
  }
}

/** Server reasons come as fragments ("already sitting"); show them as sentences. */
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const capital = t[0].toUpperCase() + t.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

export const link = new Link();
