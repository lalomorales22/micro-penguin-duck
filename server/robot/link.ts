// Which duck the app is talking to.
//
// The stage always has one duck on it: the simulator, the practice duck (the
// simulator behind the real robot's protocol) or a real duck reached through
// its control socket. Beside that, a stock duck can be reached over Wi-Fi with
// its setup code, for status and buttons. This keeps track of both, makes and
// drops the connections, and tells the screens.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Footwear } from "../../shared/robot/spec.ts";
import { DuckStage, WaitingStage, type Skeleton } from "../duck-stage.ts";
import type { StageBase } from "../stage-base.ts";
import type { Store } from "../store.ts";
import type { PracticeRobot } from "./practice-robot.ts";
import { RobotdDriver, openSocket } from "./robotd.ts";
import { WifiSession, type WifiAction, type WifiDuck, type WifiResult } from "./wifi.ts";

export interface StageDuck {
  kind: "practice" | "robot";
  name: string;
  serial: string | null;
  api: number | null;
  daemon: string | null;
  volts: number | null;
  percent: number | null;
  healthy: boolean;
  reason: string | null;
  /** How it is reached, as a phrase. */
  via: string;
}

export interface DuckLinkState {
  /** Who is on stage instead of the simulator, if anyone. */
  onStage: StageDuck | null;
  /** A sentence while a connection is being made. */
  busy: string | null;
  /** The last thing that went wrong, as a sentence. */
  problem: string | null;
  /** A stock duck reached over Wi-Fi: status and buttons. */
  wifi: WifiDuck | null;
  /** The last duck reached over Wi-Fi, to offer it again. Its setup code stays on the computer. */
  remembered: { host: string; name: string; hasCode: boolean } | null;
  /** The app is running on the duck itself: there is no simulator here. */
  onboard: boolean;
}

export interface DuckLinkOptions {
  skeletons: Record<Footwear, Skeleton>;
  store: Store;
  /** The simulator's stage; null when the app runs on the duck. */
  sim: StageBase | null;
  /** Put this stage in front of the screens. */
  use(stage: StageBase): void;
  /** The duck's own control socket, when the app runs on it. */
  onboardSocket?: string;
}

export class LinkProblem extends Error {}

const RETRY_MS = 2500;

export class DuckLink extends EventEmitter<{ change: [state: DuckLinkState]; note: [note: { kind: "info" | "warn" | "done"; text: string }] }> {
  readonly #options: DuckLinkOptions;
  readonly #waiting: WaitingStage | null;
  #stage: DuckStage | null = null;
  #driver: RobotdDriver | null = null;
  #practice: PracticeRobot | null = null;
  #kind: "practice" | "robot" = "robot";
  #via = "";
  #wifi: WifiSession | null = null;
  #busy: string | null = null;
  #problem: string | null = null;
  #working: Promise<unknown> = Promise.resolve();
  #ticker: NodeJS.Timeout | null = null;
  #retry: NodeJS.Timeout | null = null;
  #disposed = false;

  constructor(options: DuckLinkOptions) {
    super();
    this.#options = options;
    this.#waiting = options.sim ? null : new WaitingStage(options.skeletons);
  }

  get onboard(): boolean {
    return this.#options.sim === null;
  }

  /** The stage to show before any duck answers: the simulator, or an empty floor when there is none. */
  get home(): StageBase {
    return this.#options.sim ?? (this.#waiting as WaitingStage);
  }

  state(): DuckLinkState {
    const driver = this.#driver;
    const { store } = this.#options;
    const remembered = store.settings.duck;
    return {
      onStage: driver && this.#stage
        ? {
            kind: this.#kind,
            name: driver.identity.name ?? (this.#kind === "practice" ? "Practice duck" : "Your duck"),
            serial: driver.identity.serial,
            api: driver.identity.apiVersion,
            daemon: driver.identity.daemon,
            volts: driver.health.volts,
            percent: driver.health.percent,
            healthy: driver.health.healthy,
            reason: driver.health.reason,
            via: this.#via,
          }
        : null,
      busy: this.#busy,
      problem: this.#problem,
      wifi: this.#wifi && !this.#wifi.closed ? this.#wifi.duck : null,
      remembered: remembered ? { ...remembered, hasCode: Boolean(store.secrets.setupCodes[remembered.host]) } : null,
      onboard: this.onboard,
    };
  }

  #changed(): void {
    if (!this.#disposed) this.emit("change", this.state());
  }

  /** One connection change at a time. */
  #exclusive<T>(label: string, work: () => Promise<T>): Promise<T> {
    const run = this.#working.then(async () => {
      this.#busy = label;
      this.#problem = null;
      this.#changed();
      try {
        return await work();
      } catch (error) {
        this.#problem = (error as Error).message;
        throw new LinkProblem(this.#problem);
      } finally {
        this.#busy = null;
        this.#changed();
      }
    });
    this.#working = run.catch(() => undefined);
    return run;
  }

  // ---- the duck on stage ------------------------------------------------------

  /** Put the practice duck on stage: the simulator, spoken to exactly as a real duck is. */
  connectPractice(): Promise<void> {
    return this.#exclusive("Waking the practice duck…", async () => {
      if (this.onboard) throw new Error("There is no practice duck on the duck itself.");
      await this.#leave();
      const sim = this.#options.sim as StageBase;
      await sim.stop(); // one simulated duck at a time is kind to a small computer
      try {
        const practice = process.env.MPD_BUILD === "onboard" ? null : await import("./practice-robot.ts");
        if (!practice) throw new Error("There is no practice duck on the duck itself.");
        const { PracticeRobot } = practice;
        const socket = path.join(os.tmpdir(), `mpd-practice-${process.pid}.sock`);
        const robot = await PracticeRobot.create({ name: "Practice duck", footwear: this.#options.store.settings.footwear });
        this.#practice = robot;
        await robot.listen(socket);
        robot.start();
        const driver = await RobotdDriver.open(() => openSocket(socket));
        await this.#enter("practice", driver, "the robot's own protocol, on this computer");
      } catch (error) {
        await this.#leave();
        await this.#goHome();
        throw error;
      }
    });
  }

  /** Put a real duck on stage through its control socket (on the duck, or forwarded from it). */
  connectSocket(socket: string): Promise<void> {
    return this.#exclusive("Reaching the duck…", async () => {
      const file = socket.trim();
      if (!file) throw new Error("Give the path of the duck's control socket.");
      const driver = await RobotdDriver.open(() => openSocket(file));
      await this.#leave();
      await this.#options.sim?.stop();
      await this.#enter("robot", driver, this.onboard ? "its own control service" : `the control socket at ${file}`);
    });
  }

  /** Back to the simulator (or, on the duck, to waiting for it). */
  disconnect(): Promise<void> {
    return this.#exclusive("Letting the duck go…", async () => {
      await this.#leave();
      await this.#goHome();
    });
  }

  async #enter(kind: "practice" | "robot", driver: RobotdDriver, via: string): Promise<void> {
    const stage = new DuckStage(this.#options.skeletons, driver);
    this.#kind = kind;
    this.#via = via;
    this.#driver = driver;
    this.#stage = stage;
    driver.once("lost", (reason) => void this.#lost(driver, reason));
    this.#options.use(stage);
    await stage.start();
    this.#ticker = setInterval(() => this.#changed(), 3000);
  }

  async #leave(): Promise<void> {
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = null;
    const stage = this.#stage, driver = this.#driver, practice = this.#practice;
    this.#stage = null;
    this.#driver = null;
    this.#practice = null;
    await stage?.stop();
    driver?.close();
    await practice?.dispose();
    if (practice) fs.rmSync(path.join(os.tmpdir(), `mpd-practice-${process.pid}.sock`), { force: true });
  }

  async #goHome(): Promise<void> {
    const home = this.home;
    this.#options.use(home);
    await home.start();
  }

  async #lost(driver: RobotdDriver, reason: string): Promise<void> {
    if (this.#driver !== driver || this.#disposed) return;
    await this.#working;
    if (this.#driver !== driver) return;
    await this.#leave();
    await this.#goHome();
    this.#problem = reason;
    this.emit("note", { kind: "warn", text: this.onboard ? `${reason} Trying again…` : `${reason} Back to the simulator.` });
    this.#changed();
    if (this.onboard) this.watchOnboard();
  }

  /** On the duck: keep trying its control socket until it answers. */
  watchOnboard(): void {
    const socket = this.#options.onboardSocket;
    if (!socket || this.#disposed || this.#retry) return;
    const attempt = (): void => {
      this.#retry = null;
      if (this.#disposed || this.#driver) return;
      this.connectSocket(socket).catch(() => {
        if (!this.#disposed) this.#retry = setTimeout(attempt, RETRY_MS);
      });
    };
    attempt();
  }

  // ---- a stock duck over Wi-Fi ------------------------------------------------

  /** Open a stock duck's Wi-Fi door. Leave `code` out to use the one remembered for that address. */
  wifiConnect(host: string, code?: string): Promise<void> {
    return this.#exclusive("Knocking on the duck's door…", async () => {
      const { store } = this.#options;
      const address = host.trim();
      const text = code?.trim() || store.secrets.setupCodes[address] || "";
      if (!address) throw new Error("Type the duck's address: its name on your network (like duck-1a2b.local) or its IP address.");
      const session = await WifiSession.open(address, text);
      this.#wifi?.close();
      this.#wifi = session;
      session.on("change", () => this.#changed());
      session.on("lost", (reason) => {
        if (this.#wifi !== session) return;
        this.#wifi = null;
        this.#problem = reason;
        this.#changed();
      });
      store.secrets.setupCodes[address] = text;
      store.saveSecrets();
      store.settings.duck = { host: address, name: session.duck.name ?? address };
      store.saveSettings();
    });
  }

  wifiDisconnect(): void {
    this.#wifi?.close();
    this.#wifi = null;
    this.#changed();
  }

  /** Forget the remembered duck and its setup code. */
  forget(): void {
    const { store } = this.#options;
    const remembered = store.settings.duck;
    if (remembered) delete store.secrets.setupCodes[remembered.host];
    store.settings.duck = null;
    store.saveSecrets();
    store.saveSettings();
    this.#changed();
  }

  async wifiAct(action: WifiAction): Promise<WifiResult> {
    if (!this.#wifi || this.#wifi.closed) return { ok: false, reason: "no duck is connected over Wi-Fi" };
    return this.#wifi.act(action);
  }

  get wifi(): WifiSession | null {
    return this.#wifi && !this.#wifi.closed ? this.#wifi : null;
  }

  /** The practice robot, while it is on stage. */
  get practice(): PracticeRobot | null {
    return this.#practice;
  }

  /** The duck on stage, when there is one, to ask it things the remote does not. */
  get robot(): RobotdDriver | null {
    return this.#stage ? this.#driver : null;
  }

  /**
   * Whether the duck on stage reads files from the disk this app writes to:
   * true for the practice duck and for the app's own copy on the duck, false
   * for a control socket forwarded from somewhere else.
   */
  get sharesDisk(): boolean {
    return this.#kind === "practice" || this.onboard;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#retry) clearTimeout(this.#retry);
    this.#wifi?.close();
    await this.#working;
    await this.#leave();
  }
}
