// micro-penguin-duck — the app's server.
//
//   node server/main.ts            serve the built app on http://localhost:4747
//   node server/main.ts --dev      the same, with the UI rebuilt live as you edit
//   --port 5000  --host 127.0.0.1  --data /some/dir  --no-open
//   --robotd /path/to/robotd.sock  put the duck behind that control socket on stage at start
//   --onboard                      run on the duck itself: no simulator, the duck is the stage
//   --root /some/dir               where dist/ and public/ are, when they are not beside the code
//
// One process does everything: it runs the simulated duck, keeps your moves,
// talks to the AI you chose and to a real duck, and serves the pages. The
// simulator, the practice coach and the AI's test runs are loaded only when
// there is a simulator to run, so the same program fits on the duck.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { SOUNDS } from "../shared/link/driver.ts";
import { LIMITS, MoveError, STICK_RANGE, STOCK_SKILLS, sanitizeMove, type Move } from "../shared/moves/schema.ts";
import type { Footwear } from "../shared/robot/spec.ts";
import { PROJECT_ROOT, PUBLIC_DIR } from "../shared/sim/node.ts";
import { CLAUDE_MODELS, check as checkClaude } from "./ai/claude.ts";
import { AiError, canChat, detect, listModels, normalizeHost, pickModel } from "./ai/ollama.ts";
import type { App } from "./app.ts";
import type { Coach } from "./coach.ts";
import type { Skeleton } from "./duck-stage.ts";
import { HttpError, Router, cookie, hostAllowed, isLoopback, lanAddresses, readBody, safeEqual, sameOrigin, sendFile, sendJson, tokenFor, type Context } from "./http.ts";
import type { Lab } from "./lab.ts";
import type { BrainsFor } from "./engines.ts";
import { BrainProblem, DuckBrains, type BrainJob, type SkillRun } from "./robot/brains.ts";
import type { FlashTarget, Flasher } from "./robot/flash.ts";
import { DuckLink, LinkProblem } from "./robot/link.ts";
import type { WifiAction } from "./robot/wifi.ts";
import type { StageBase, StageEvents } from "./stage-base.ts";
import { Store, StoreError } from "./store.ts";

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const option = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

// The copy built for the duck (scripts/build-onboard.ts) is made with MPD_BUILD fixed to "onboard",
// which lets the bundler leave the simulator out of it altogether.
const ONBOARD = process.env.MPD_BUILD === "onboard" || flag("onboard");
const DEV = flag("dev") && !ONBOARD;
const ROBOTD = option("robotd") ?? process.env.MPD_ROBOTD ?? (ONBOARD ? "/run/robotd.sock" : undefined);
const PORT = Number(option("port") ?? process.env.PORT ?? 4747);
// A name your network knows this computer by (studio.local, say), shown to phones in place of its numbers.
const NAME = (option("name") ?? process.env.MPD_NAME ?? "").trim().replace(/^https?:\/\//, "").replace(/[/:].*$/, "");
const reachedAt = (): string[] => (NAME ? [NAME] : lanAddresses());
const HOST = option("host") ?? process.env.HOST ?? "0.0.0.0";
const ROOT = option("root") || process.env.MPD_ROOT ? path.resolve((option("root") ?? process.env.MPD_ROOT) as string) : PROJECT_ROOT;
const DATA_DIR = path.resolve(option("data") ?? process.env.MPD_DATA ?? path.join(ROOT, "data"));
const DIST = path.join(ROOT, "dist");
const RENDER_DIR = ROOT === PROJECT_ROOT ? path.join(PUBLIC_DIR, "model", "render") : path.join(ROOT, "public", "model", "render");
const VERSION = process.env.MPD_VERSION ?? readVersion();
const COOKIE = "mpd_device";

function readVersion(): string {
  try {
    return (JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  } catch {
    // An installed copy has no package.json: the installer leaves a VERSION file beside the program.
    try {
      return fs.readFileSync(path.join(ROOT, "VERSION"), "utf8").trim() || "0.0.0";
    } catch {
      return "0.0.0";
    }
  }
}

function fail(message: string): never {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

/** What the 3D view draws for one footwear, and how its bodies hang together. */
function skeleton(footwear: Footwear): Skeleton {
  const file = path.join(RENDER_DIR, `${footwear}.json`);
  if (!fs.existsSync(file)) fail(`The robot's 3D model is not installed yet. Run:  ./install.sh   (or: npm run prepare-assets)`);
  const pack = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: number; bodies: { name: string }[]; kinematics?: Skeleton["kinematics"] };
  if (!pack.kinematics) fail(`The robot's 3D model was made by an older version of the app. Run:  npm run prepare-assets`);
  return { bodies: pack.bodies.map((b) => b.name), kinematics: pack.kinematics };
}

const store = new Store(DATA_DIR);
const skeletons = { feet: skeleton("feet"), wheels: skeleton("wheels") };
const sockets = new Set<WebSocket>();

// The simulator and everything that needs it. None of it exists on the duck.
const sim = process.env.MPD_BUILD === "onboard" || ONBOARD ? null : await import("./stage.ts");
const labModule = process.env.MPD_BUILD === "onboard" || ONBOARD ? null : await import("./lab.ts");
// Your own networks for the simulated ducks. The Train routes, which know the shelf, are set up further down.
let brainsFor: BrainsFor | undefined;
const yourBrains: BrainsFor = (footwear) => (brainsFor ? brainsFor(footwear) : Promise.resolve({}));
const lab: Lab | null = labModule ? new labModule.Lab(yourBrains) : null;
const coachModule = process.env.MPD_BUILD === "onboard" || ONBOARD ? null : await import("./coach.ts");
const coach: Coach | null = coachModule && lab ? new coachModule.Coach(lab) : null;
const simStage = sim ? new sim.Stage({ feet: skeletons.feet.bodies, wheels: skeletons.wheels.bodies }, store.settings.footwear, store.settings.playground, yourBrains) : null;
const NO_SIMULATOR = "This is the duck's own copy of the app, and it has no simulator. Do that in the app on your computer.";

const link = new DuckLink({ skeletons, store, sim: simStage, use: (next) => use(next), onboardSocket: ONBOARD ? ROBOTD : undefined });
let stage: StageBase = link.home;

/**
 * Pushes are numbered, and every reply says how many had gone out when it was
 * made. A screen hears the same news two ways (the reply to its own request,
 * and the push to everyone) in either order; the numbers are how it tells
 * which is the newer word, so a slow reply never undoes a push.
 */
let pushes = 0;

const app: App = {
  version: VERSION,
  root: ROOT,
  port: PORT,
  store,
  stage,
  lab,
  sockets,
  broadcast(message) {
    const text = JSON.stringify({ ...message, seq: ++pushes });
    for (const socket of sockets) if (socket.readyState === socket.OPEN) socket.send(text);
  },
};

// ---- the duck on stage ---------------------------------------------------------------

const onFrame = (...[frame]: StageEvents["frame"]): void => {
  for (const ws of sockets) {
    // A screen that cannot keep up skips frames instead of falling behind.
    if (ws.readyState === ws.OPEN && ws.bufferedAmount < 48_000) ws.send(frame, { binary: true });
  }
};
const onState = (...[state]: StageEvents["state"]): void => app.broadcast({ type: "state", state });
const onScene = (...[scene]: StageEvents["scene"]): void => app.broadcast({ type: "scene", scene });
const onNote = (...[note]: StageEvents["note"]): void => app.broadcast({ type: "note", note });

function listen(to: StageBase): void {
  to.on("frame", onFrame);
  to.on("state", onState);
  to.on("scene", onScene);
  to.on("note", onNote);
}

/** Put another duck in front of the screens: the simulator, the practice duck, a real one. */
function use(next: StageBase): void {
  if (next === stage) return;
  stage.off("frame", onFrame);
  stage.off("state", onState);
  stage.off("scene", onScene);
  stage.off("note", onNote);
  stage.setViewers(0);
  stage = next;
  app.stage = next;
  listen(next);
  next.setViewers(sockets.size);
  app.broadcast({ type: "scene", scene: next.scene });
  app.broadcast({ type: "state", state: next.state() });
}
listen(stage);
link.on("change", (duck) => app.broadcast({ type: "duck", duck }));
link.on("note", (note) => app.broadcast({ type: "note", note }));

// ---- who may come in -----------------------------------------------------------

const attempts = new Map<string, { count: number; since: number }>();

function allowed(req: IncomingMessage): boolean {
  if (isLoopback(req.socket.remoteAddress)) return true;
  const token = cookie(req, COOKIE);
  return token !== undefined && safeEqual(token, tokenFor(store.secrets.accessCode));
}

function deviceCookie(): string {
  return `${COOKIE}=${tokenFor(store.secrets.accessCode)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict`;
}

function tryCode(req: IncomingMessage, code: unknown): boolean {
  const who = req.socket.remoteAddress ?? "?";
  const now = Date.now();
  const entry = attempts.get(who);
  if (entry && now - entry.since < 60_000 && entry.count >= 8) throw new HttpError(429, "Too many tries. Wait a minute.");
  const given = typeof code === "string" ? code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
  const want = store.secrets.accessCode.replace(/[^A-Z0-9]/g, "");
  if (given.length === want.length && safeEqual(given, want)) {
    // Only wrong guesses count: the app on a computer lets itself in here every time it sends something.
    attempts.delete(who);
    return true;
  }
  if (!entry || now - entry.since >= 60_000) attempts.set(who, { count: 1, since: now });
  else entry.count++;
  return false;
}

// ---- the API ---------------------------------------------------------------------

const router = new Router();
const footwearOf = (value: unknown): Footwear => (value === "wheels" ? "wheels" : "feet");
const num = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);

function publicSettings() {
  const { ai, footwear, playground, duck, companion } = store.settings;
  return { ai: { ...ai, claudeKeySet: store.secrets.claudeKey !== "" }, footwear, playground, duck, companion };
}

function reportsFor(moves: readonly Move[]) {
  const out: Record<string, unknown> = {};
  for (const move of moves) {
    for (const footwear of ["feet", "wheels"] as const) {
      if (move.footwear !== "any" && move.footwear !== footwear) continue;
      const report = store.report(move, footwear);
      if (report) out[`${move.id}|${footwear}`] = report;
    }
  }
  return out;
}

function library() {
  const moves = store.moves();
  return { moves, galleries: store.galleries(), reports: reportsFor(moves) };
}

/** Try every move nobody has measured yet, quietly, so the gallery can show where each one goes. */
let measuring = false;
async function measureLibrary(): Promise<void> {
  if (measuring || !lab || !simStage) return;
  measuring = true;
  try {
    let changed = false;
    for (const move of store.moves()) {
      for (const footwear of ["feet", "wheels"] as const) {
        if (move.footwear !== "any" && move.footwear !== footwear) continue;
        if (move.footwear === "any" && footwear !== simStage.footwear) continue;
        if (store.report(move, footwear)) continue;
        try {
          store.saveReport(move, footwear, await lab.simulate(move, footwear));
          changed = true;
        } catch (error) {
          console.error(`could not measure "${move.name}":`, (error as Error).message);
        }
      }
    }
    if (changed) app.broadcast({ type: "library", ...library() });
  } finally {
    measuring = false;
  }
}

router.add("GET", "/api/hello", (ctx) => ({ app: "micro-penguin-duck", version: VERSION, locked: !allowed(ctx.req) }), true);

router.add("POST", "/api/unlock", async (ctx) => {
  const body = await ctx.body<{ code?: string }>();
  if (!tryCode(ctx.req, body.code)) throw new HttpError(403, "That is not the code shown on the computer.");
  ctx.res.setHeader("Set-Cookie", deviceCookie());
  return { ok: true };
}, true);

router.add("GET", "/api/boot", async (ctx) => {
  const urls = reachedAt().map((address) => `http://${address}:${PORT}/`);
  return {
    version: VERSION,
    local: ctx.local,
    settings: publicSettings(),
    ...library(),
    playgrounds: sim ? Object.entries(sim.PLAYGROUNDS).map(([id, p]) => ({ id, label: p.label })) : [],
    skills: STOCK_SKILLS,
    sounds: SOUNDS,
    limits: LIMITS,
    sticks: STICK_RANGE,
    claudeModels: CLAUDE_MODELS,
    scene: stage.scene,
    state: stage.state(),
    practice: coach?.state() ?? null,
    duck: link.state(),
    flash: flashState(),
    brains: train ? await train.view() : null,
    onboard: ONBOARD,
    // Only the computer itself is told the code other devices need.
    phone: ctx.local ? { code: store.secrets.accessCode, urls } : null,
  };
});

router.add("POST", "/api/moves", async (ctx) => {
  const body = await ctx.body<{ move?: unknown }>();
  const move = store.saveMove(body.move);
  app.broadcast({ type: "library", ...library() });
  void measureLibrary();
  return { move };
});

router.add("DELETE", "/api/moves/:id", (ctx) => {
  store.deleteMove(ctx.params.id);
  app.broadcast({ type: "library", ...library() });
  return { ok: true };
});

router.add("POST", "/api/galleries", async (ctx) => {
  const gallery = store.addGallery((await ctx.body<{ name?: string }>()).name);
  app.broadcast({ type: "library", ...library() });
  return { gallery };
});

router.add("PATCH", "/api/galleries/:id", async (ctx) => {
  const gallery = store.renameGallery(ctx.params.id, (await ctx.body<{ name?: string }>()).name);
  app.broadcast({ type: "library", ...library() });
  return { gallery };
});

router.add("DELETE", "/api/galleries/:id", (ctx) => {
  store.deleteGallery(ctx.params.id);
  app.broadcast({ type: "library", ...library() });
  return { ok: true };
});

router.add("GET", "/api/export", (ctx) => {
  const mine = store.moves().filter((m) => m.author !== "built-in");
  ctx.res.setHeader("Content-Disposition", `attachment; filename="micro-penguin-duck-moves.json"`);
  return { app: "micro-penguin-duck", version: VERSION, exportedAt: new Date().toISOString(), galleries: store.galleries().filter((g) => !g.locked), moves: mine };
});

router.add("POST", "/api/import", async (ctx) => {
  const body = await ctx.body<{ moves?: unknown[]; galleries?: { id?: string; name?: string }[] }>();
  if (!Array.isArray(body.moves)) throw new HttpError(400, "That file has no moves in it.");
  const known = new Set(store.galleries().map((g) => g.id));
  const renamed = new Map<string, string>();
  for (const gallery of body.galleries ?? []) {
    if (!gallery?.id || known.has(gallery.id) || typeof gallery.name !== "string") continue;
    renamed.set(gallery.id, store.addGallery(gallery.name).id);
  }
  let added = 0;
  const skipped: string[] = [];
  for (const raw of body.moves.slice(0, 500)) {
    try {
      const item = raw as { gallery?: string; id?: string };
      store.saveMove({ ...(raw as object), gallery: renamed.get(item.gallery ?? "") ?? item.gallery });
      added++;
    } catch (error) {
      skipped.push((error as Error).message);
    }
  }
  app.broadcast({ type: "library", ...library() });
  void measureLibrary();
  return { added, skipped };
});

router.add("POST", "/api/simulate", async (ctx) => {
  const body = await ctx.body<{ move?: unknown; footwear?: string }>();
  if (!lab) throw new HttpError(503, NO_SIMULATOR);
  const footwear = footwearOf(body.footwear);
  const move = sanitizeMove(body.move, { footwear });
  const report = await lab.simulate(move, footwear);
  store.saveReport(move, footwear, report);
  return { move, report };
});

router.add("POST", "/api/settings", async (ctx) => {
  const body = await ctx.body<{ ai?: Record<string, unknown>; claudeKey?: string | null }>();
  const ai = store.settings.ai;
  if (body.ai) {
    const { provider, ollamaHost, ollamaModel, claudeModel } = body.ai;
    if (provider === "ollama" || provider === "claude" || provider === "off") ai.provider = provider;
    if (typeof ollamaHost === "string") {
      ai.ollamaHost = normalizeHost(ollamaHost).slice(0, 200);
      // An address you typed is one to try again later, when you are back on that network.
      if (ai.ollamaHost) ai.ollamaSeen = [ai.ollamaHost, ...ai.ollamaSeen.filter((host) => host !== ai.ollamaHost)].slice(0, 6);
    }
    if (typeof ollamaModel === "string") ai.ollamaModel = ollamaModel.slice(0, 120);
    if (typeof claudeModel === "string" && CLAUDE_MODELS.some((m) => m.id === claudeModel)) ai.claudeModel = claudeModel;
    store.saveSettings();
  }
  if (body.claudeKey !== undefined) {
    // A key is only ever accepted from the computer the server runs on.
    if (!ctx.local) throw new HttpError(403, "For safety, the Claude key can only be set on the computer running the app.");
    store.secrets.claudeKey = typeof body.claudeKey === "string" ? body.claudeKey.trim().slice(0, 300) : "";
    store.saveSecrets();
  }
  app.broadcast({ type: "settings", settings: publicSettings() });
  return { settings: publicSettings() };
});

router.add("GET", "/api/ai/status", async () => {
  const ai = store.settings.ai;
  const ollama: { host: string; reachable: boolean; models: { name: string; size: number; parameters: string }[]; error?: string } = { host: ai.ollamaHost, reachable: false, models: [] };
  try {
    ollama.models = (await listModels(ai.ollamaHost)).filter(canChat).map(({ name, size, parameters }) => ({ name, size, parameters }));
    ollama.reachable = true;
  } catch (error) {
    ollama.error = (error as Error).message;
  }
  return { provider: ai.provider, ollama, claude: { keySet: store.secrets.claudeKey !== "", model: ai.claudeModel } };
});

router.add("POST", "/api/ai/detect", async () => {
  const found = await detect(store.settings.ai.ollamaHost, store.settings.ai.ollamaSeen);
  if (!found) throw new HttpError(404, "No Ollama server answered: not at that address, not anywhere it has answered before, and not on this computer. Start Ollama, or type the address of the computer it runs on.");
  const ai = store.settings.ai;
  ai.ollamaHost = found.host;
  ai.ollamaSeen = [found.host, ...ai.ollamaSeen.filter((host) => host !== found.host)].slice(0, 6);
  const usable = found.models.filter(canChat);
  if (!usable.some((m) => m.name === ai.ollamaModel)) ai.ollamaModel = pickModel(found.models);
  store.saveSettings();
  app.broadcast({ type: "settings", settings: publicSettings() });
  return { host: found.host, models: usable.map(({ name, size, parameters }) => ({ name, size, parameters })), settings: publicSettings() };
});

router.add("POST", "/api/ai/check-claude", async () => {
  const info = await checkClaude(store.secrets.claudeKey, store.settings.ai.claudeModel);
  return { ok: true, ...info };
});

const composing = new Set<AbortController>();
router.add("POST", "/api/ai/compose", async (ctx) => {
  const body = await ctx.body<{ prompt?: string; footwear?: string; base?: unknown }>();
  const composer = process.env.MPD_BUILD === "onboard" ? null : await import("./ai/compose.ts");
  if (!lab || !composer) throw new HttpError(503, NO_SIMULATOR);
  const { compose } = composer;
  const footwear = footwearOf(body.footwear);
  const base = body.base ? sanitizeMove(body.base, { footwear }) : undefined;
  const abort = new AbortController();
  composing.add(abort);
  ctx.res.on("close", () => {
    if (!ctx.res.writableEnded) abort.abort();
  });
  try {
    const result = await compose(store, lab, { prompt: String(body.prompt ?? ""), footwear, base }, abort.signal);
    store.saveReport(result.move, footwear, result.report);
    return result;
  } finally {
    composing.delete(abort);
  }
});

// Practice: the simulated duck improves a move by trial and error.
router.add("GET", "/api/practice", () => ({ practice: coach?.state() ?? null }));

router.add("POST", "/api/practice", async (ctx) => {
  const body = await ctx.body<{ move?: unknown; footwear?: string; goal?: { forward?: number; left?: number; turned?: number }; rounds?: number }>();
  if (!coach) throw new HttpError(503, NO_SIMULATOR);
  const footwear = footwearOf(body.footwear);
  const move = sanitizeMove(body.move, { footwear });
  const goal = { forward: num(body.goal?.forward), left: num(body.goal?.left), turned: num(body.goal?.turned) };
  return { practice: await coach.start({ move, footwear, goal, rounds: typeof body.rounds === "number" ? body.rounds : undefined }) };
});

router.add("POST", "/api/practice/stop", () => {
  coach?.stop();
  return { practice: coach?.state() ?? null };
});

// The duck: who is on stage, and a stock duck over Wi-Fi.
router.add("GET", "/api/duck", () => ({ duck: link.state() }));

router.add("POST", "/api/duck/practice", async () => {
  await link.connectPractice();
  return { duck: link.state() };
});

router.add("POST", "/api/duck/socket", async (ctx) => {
  // A path on this computer's disk: only this computer may name one.
  if (!ctx.local) throw new HttpError(403, "For safety, a control socket can only be chosen on the computer running the app.");
  await link.connectSocket(String((await ctx.body<{ path?: string }>()).path ?? ""));
  return { duck: link.state() };
});

router.add("POST", "/api/duck/disconnect", async () => {
  await link.disconnect();
  return { duck: link.state() };
});

router.add("POST", "/api/duck/wifi", async (ctx) => {
  const body = await ctx.body<{ host?: string; code?: string }>();
  await link.wifiConnect(String(body.host ?? ""), typeof body.code === "string" ? body.code : undefined);
  return { duck: link.state() };
});

router.add("POST", "/api/duck/wifi/act", async (ctx) => {
  const body = await ctx.body<{ do?: string; name?: string; tag?: string; mode?: string }>();
  let action: WifiAction;
  if (body.do === "start" || body.do === "stand" || body.do === "hold" || body.do === "rest") action = { do: body.do };
  else if (body.do === "skill" && typeof body.name === "string") action = { do: "skill", name: body.name.slice(0, 64) };
  else if (body.do === "sound" && (SOUNDS as readonly string[]).includes(String(body.tag))) action = { do: "sound", tag: String(body.tag) };
  else if (body.do === "mode" && (body.mode === "walk" || body.mode === "roller")) action = { do: "mode", mode: body.mode };
  else throw new HttpError(400, "The app did not understand that.");
  return { result: await link.wifiAct(action), duck: link.state() };
});

router.add("POST", "/api/duck/wifi/disconnect", () => {
  link.wifiDisconnect();
  return { duck: link.state() };
});

router.add("POST", "/api/duck/forget", () => {
  link.wifiDisconnect();
  link.forget();
  return { duck: link.state() };
});

// "Flash now": putting this app on the duck. Done from the computer, never from the duck's own copy.
const flashModule = process.env.MPD_BUILD === "onboard" || ONBOARD ? null : await import("./robot/flash.ts");
const BUNDLE_DIR = path.join(ROOT, "onboard", "dist");
const flasher: Flasher | null = flashModule
  ? new flashModule.Flasher({
      bundleDir: BUNDLE_DIR,
      backupDir: path.join(DATA_DIR, "duck-backups"),
      knownKeys: store.settings.knownDucks,
      remember(host, fingerprint) {
        store.settings.knownDucks[host] = fingerprint;
        store.saveSettings();
      },
    })
  : null;
const build = { running: false, log: [] as string[], problem: null as string | null };
const flashState = () => (flasher ? { ...flasher.state(), build } : null);
flasher?.on("change", () => app.broadcast({ type: "flash", flash: flashState() }));

function flashTarget(body: { host?: unknown; port?: unknown; user?: unknown; password?: unknown }): FlashTarget {
  const host = typeof body.host === "string" ? body.host.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(host)) throw new HttpError(400, "Type the duck's address: its name on your network (like duck-1a2b.local) or its IP address.");
  const port = typeof body.port === "number" && body.port > 0 && body.port < 65536 ? Math.round(body.port) : undefined;
  return { host, port, user: typeof body.user === "string" && body.user.trim() ? body.user.trim().slice(0, 64) : undefined, password: typeof body.password === "string" && body.password ? body.password.slice(0, 200) : undefined };
}
const NOT_HERE = "This is the duck's own copy of the app. Flash it from the app on your computer.";
/** One job on the duck at a time. */
function flashFree(): Flasher {
  if (!flasher) throw new HttpError(503, NOT_HERE);
  if (flasher.state().running) throw new HttpError(409, "The duck is already being worked on. Wait for that to finish.");
  return flasher;
}
const flashFailed = (error: Error): void => console.error("flash:", error.message);

router.add("GET", "/api/duck/flash", () => ({ flash: flashState() }));

router.add("POST", "/api/duck/flash/build", () => {
  if (!flasher) throw new HttpError(503, NOT_HERE);
  if (build.running) return { flash: flashState() };
  build.running = true;
  build.log = [];
  build.problem = null;
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "build-onboard.ts")], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
  const hear = (chunk: Buffer): void => {
    for (const line of chunk.toString("utf8").split(/[\r\n]+/)) if (line.trim() && !line.includes("Downloading")) build.log = [...build.log.slice(-7), line.trim()];
    app.broadcast({ type: "flash", flash: flashState() });
  };
  child.stdout.on("data", hear);
  child.stderr.on("data", hear);
  child.on("error", (error) => {
    build.running = false;
    build.problem = error.message;
    app.broadcast({ type: "flash", flash: flashState() });
  });
  child.on("close", (code) => {
    build.running = false;
    build.problem = code === 0 ? null : build.log.at(-1) ?? "The build did not finish.";
    app.broadcast({ type: "flash", flash: flashState() });
  });
  return { flash: flashState() };
});

router.add("POST", "/api/duck/flash/check", async (ctx) => {
  const body = await ctx.body<Record<string, unknown>>();
  const target = flashTarget(body);
  flashFree().check(target, body.acceptNewKey === true).catch(flashFailed);
  return { flash: flashState(), plan: flashModule?.plan({ keep: body.keep === true, pauseUpdates: body.pauseUpdates === true }) ?? [] };
});

router.add("POST", "/api/duck/flash/install", async (ctx) => {
  const body = await ctx.body<Record<string, unknown>>();
  const target = flashTarget(body);
  const job = flashFree();
  if (!job.bundle().ready) throw new HttpError(409, "The duck's copy of the app has not been built yet. Press “Build it” first.");
  job
    .install(target, { keep: body.keep === true, pauseUpdates: body.pauseUpdates === true, acceptNewKey: body.acceptNewKey === true, accessCode: store.secrets.accessCode })
    .then((done) => {
      if (!done.result?.ok || !done.result.url) return;
      store.settings.companion = { host: target.host, url: done.result.url, version: done.bundle.version ?? VERSION };
      store.saveSettings();
      app.broadcast({ type: "settings", settings: publicSettings() });
    })
    .catch(flashFailed);
  return { flash: flashState() };
});

router.add("POST", "/api/duck/flash/remove", async (ctx) => {
  const body = await ctx.body<Record<string, unknown>>();
  const target = flashTarget(body);
  flashFree()
    .remove(target, body.keepMoves === true, body.acceptNewKey === true)
    .then((done) => {
      if (!done.result?.ok || store.settings.companion?.host !== target.host) return;
      store.settings.companion = null;
      store.saveSettings();
      app.broadcast({ type: "settings", settings: publicSettings() });
    })
    .catch(flashFailed);
  return { flash: flashState() };
});

/** Talk to the app's copy on a duck the way a browser would: unlock with its code, then use the cookie. */
async function companion(url: string, code: string): Promise<{ origin: string; cookie: string; call(pathname: string, body?: unknown): Promise<Record<string, unknown>> }> {
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    throw new HttpError(400, "That is not an address. It looks like http://duck-1a2b.local:4747");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") throw new HttpError(400, "That is not a web address.");
  const origin = base.origin;
  const ask = async (pathname: string, body: unknown, cookieValue?: string): Promise<Response> => {
    try {
      return await fetch(`${origin}${pathname}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(cookieValue ? { Cookie: cookieValue } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new HttpError(502, `The app on the duck is not answering at ${origin}. Is the duck on, and was the app installed since it last restarted?`);
    }
  };
  const hello = await ask("/api/hello", undefined);
  if (!hello.ok || ((await hello.json().catch(() => null)) as { app?: string } | null)?.app !== "micro-penguin-duck") throw new HttpError(502, `Something answers at ${origin}, but it is not this app.`);
  const unlocked = await ask("/api/unlock", { code });
  if (!unlocked.ok) throw new HttpError(502, "The app on the duck did not accept the code. Open it in a browser to see its code, and type that here.");
  const cookieValue = (unlocked.headers.get("set-cookie") ?? "").split(";")[0];
  return {
    origin,
    cookie: cookieValue,
    async call(pathname, body) {
      const response = await ask(pathname, body, cookieValue);
      const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) throw new HttpError(502, `The app on the duck said: ${typeof data.error === "string" ? data.error : `error ${response.status}`}`);
      return data;
    },
  };
}

// ---- networks on the duck ---------------------------------------------------------------
//
// These three are in every copy of the app, the one on the duck included: they are how a
// network trained on the computer ends up running on the robot.

const duckBrains = new DuckBrains(link, path.join(DATA_DIR, "on-duck"));
const BRAIN_JOBS: readonly BrainJob[] = ["walk", "stand", "sitstand", "groundPick", "skill"];

router.add("GET", "/api/duck/brains", () => duckBrains.state());

// The file itself is the body: POST /api/duck/brains?file=kick.onnx&job=skill&name=my_kick&duration=0.5
// A skill that runs on more than a zero command for its length says so in `run` (JSON, a SkillRun).
router.add("POST", "/api/duck/brains", async (ctx) => {
  const q = ctx.url.searchParams;
  const job = BRAIN_JOBS.find((j) => j === q.get("job"));
  if (!job) throw new HttpError(400, "Say what the network is for: walk, stand, sitstand, groundPick or skill.");
  const seconds = Number(q.get("duration"));
  let run: unknown = null;
  if (q.get("run")) {
    try {
      run = JSON.parse(q.get("run") as string);
    } catch {
      throw new HttpError(400, "The skill's settings could not be read.");
    }
  }
  const bytes = await readBody(ctx.req);
  return duckBrains.install(
    { file: path.basename(q.get("file") ?? ""), job, name: q.get("name") ?? "", durationS: Number.isFinite(seconds) && seconds > 0 ? seconds : null, run: run as SkillRun | null },
    new Uint8Array(bytes),
  );
});

router.add("POST", "/api/duck/brains/remove", async (ctx) => {
  const body = await ctx.body<{ slot?: string; skill?: string; all?: boolean }>();
  if (body.all === true) return { ...(await duckBrains.releaseAll()), state: await duckBrains.state() };
  return duckBrains.remove({ slot: typeof body.slot === "string" ? body.slot : undefined, skill: typeof body.skill === "string" ? body.skill : undefined });
});

// ---- Train: the shelf of networks and the trainer (not in the duck's own copy) --------------

const trainModule = process.env.MPD_BUILD === "onboard" || ONBOARD ? null : await import("./train/routes.ts");
const train = trainModule
  ? trainModule.addTrainRoutes({
      router,
      app,
      store,
      dataDir: DATA_DIR,
      duckBrains,
      companion,
      // For the tests: a stand-in for the Hugging Face Hub on this computer. Any other address is ignored.
      hubBase: /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.MPD_HUB ?? "") ? process.env.MPD_HUB : undefined,
      async reload() {
        await Promise.all([simStage?.reload(), lab?.reload()]);
        void measureLibrary();
      },
    })
  : null;
brainsFor = train?.brainsFor;

router.add("POST", "/api/duck/send", async (ctx) => {
  const body = await ctx.body<{ url?: string; code?: string; moveIds?: string[] }>();
  const url = typeof body.url === "string" && body.url.trim() ? body.url.trim() : store.settings.companion?.url;
  if (!url) throw new HttpError(400, "Put the app on the duck first (Flash now), or type the address of a duck that has it.");
  const wanted = Array.isArray(body.moveIds) ? new Set(body.moveIds) : null;
  const moves = store.moves().filter((m) => m.author !== "built-in" && (!wanted || wanted.has(m.id)));
  if (!moves.length) throw new HttpError(400, "There are no moves of yours to send yet. The starter moves are already on the duck.");
  const { call } = await companion(url, typeof body.code === "string" && body.code.trim() ? body.code.trim() : store.secrets.accessCode);
  const galleries = store.galleries().filter((g) => !g.locked && moves.some((m) => m.gallery === g.id));
  const answer = await call("/api/import", { moves, galleries });
  return { sent: moves.length, added: answer.added ?? 0, skipped: answer.skipped ?? [], url };
});

// ---- requests ----------------------------------------------------------------------

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void;
let vite: { middlewares: Middleware; close(): Promise<void> } | null = null;

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!hostAllowed(req.headers.host, NAME)) {
    res.writeHead(421, { "Content-Type": "text/plain" });
    res.end("This server does not answer to that name.");
    return;
  }
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const method = req.method ?? "GET";
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");

  // A phone that scanned the code on the computer's screen: let it in and tidy the address.
  if (method === "GET" && url.searchParams.has("code") && !url.pathname.startsWith("/api/")) {
    let ok = false;
    try {
      ok = tryCode(req, url.searchParams.get("code"));
    } catch {
      ok = false;
    }
    res.writeHead(302, { Location: url.pathname, ...(ok ? { "Set-Cookie": deviceCookie() } : {}) });
    res.end();
    return;
  }

  if (url.pathname.startsWith("/api/")) {
    const found = router.find(method, url.pathname);
    if (found === null) return sendJson(res, 404, { error: "There is nothing at that address." });
    if (found === "wrong-method") return sendJson(res, 405, { error: "That address does not take that kind of request." });
    try {
      if (method !== "GET" && method !== "HEAD" && !sameOrigin(req)) throw new HttpError(403, "That request did not come from this app.");
      if (!found.route.open && !allowed(req)) throw new HttpError(401, "This device has not been let in yet.");
      const ctx: Context = {
        req, res, url, params: found.params, local: isLoopback(req.socket.remoteAddress),
        async body<T>() {
          if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "Send JSON.");
          const raw = await readBody(req);
          try {
            return (raw.length ? JSON.parse(raw.toString("utf8")) : {}) as T;
          } catch {
            throw new HttpError(400, "That was not valid JSON.");
          }
        },
      };
      const result = await found.route.handler(ctx);
      if (!res.writableEnded) sendJson(res, 200, result ?? { ok: true }, { "X-Pushes": String(pushes) });
    } catch (error) {
      if (res.writableEnded) return;
      const known = error instanceof MoveError || error instanceof StoreError || error instanceof BrainProblem || (coachModule !== null && error instanceof coachModule.CoachError);
      const status = error instanceof HttpError ? error.status : known ? 400 : error instanceof AiError ? 422 : error instanceof LinkProblem ? 502 : 500;
      if (status === 500) console.error(error);
      sendJson(res, status, { error: status === 500 ? "Something went wrong inside the app. The terminal it runs in says more." : (error as Error).message });
    }
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    res.writeHead(405);
    res.end();
    return;
  }
  if (url.pathname.startsWith("/model/render/")) {
    if (sendFile(req, res, RENDER_DIR, url.pathname.slice("/model/render/".length), "public, max-age=3600")) return;
    res.writeHead(404);
    res.end();
    return;
  }
  if (vite) {
    vite.middlewares(req, res, () => {
      res.writeHead(404);
      res.end();
    });
    return;
  }
  const hashed = url.pathname.startsWith("/assets/");
  if (url.pathname !== "/" && sendFile(req, res, DIST, url.pathname, hashed ? "public, max-age=31536000, immutable" : "no-cache")) return;
  if (path.extname(url.pathname)) {
    res.writeHead(404);
    res.end();
    return;
  }
  if (!sendFile(req, res, DIST, "index.html", "no-cache")) {
    res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("The app has not been built yet. Run ./install.sh (or: npm run build), then start it again.");
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});

// ---- the live connection to each screen ----------------------------------------------

const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname !== "/ws") {
    if (!vite) socket.destroy(); // in dev, the UI's hot-reload socket shares this server
    return;
  }
  if (!hostAllowed(req.headers.host, NAME) || !sameOrigin(req) || !allowed(req)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

type Op = Record<string, unknown> & { op?: string; id?: number };

async function perform(message: Op): Promise<unknown> {
  switch (message.op) {
    case "drive":
      return void stage.drive(num(message.f), num(message.l), num(message.t));
    case "look":
      return void stage.look(message as Record<string, number>);
    case "lean":
      return void stage.lean(message.off ? null : (message as Record<string, number>));
    case "beak":
      return void stage.beak(num(message.open));
    case "skill":
      return stage.skill(String(message.name ?? ""));
    case "sound":
      return { ok: stage.sound(String(message.tag ?? "")) };
    case "power":
      if (message.action === "start" || message.action === "rest" || message.action === "relax") stage.power(message.action);
      return { ok: true };
    case "halt":
      return void stage.halt();
    case "reset":
      return void stage.reset();
    case "shove":
      return void stage.shove(num(message.f), num(message.l));
    case "kickoff":
      return { ok: stage.kickoff(message.side === "right" ? "right" : "left") };
    case "arrange": {
      const on = stage;
      await on.arrange({ footwear: message.footwear as Footwear | undefined, playground: message.playground as string | undefined });
      // What the simulator wears is remembered; what a real duck wears, it tells us itself.
      if (on.source === "sim") {
        store.settings.footwear = on.footwear;
        store.settings.playground = on.playground;
        store.saveSettings();
        void measureLibrary();
      }
      return { ok: true };
    }
    case "play": {
      const move = typeof message.moveId === "string" ? store.move(message.moveId) : message.move ? sanitizeMove(message.move) : undefined;
      if (!move) return { ok: false, reason: "That move is not in your library any more." };
      return stage.play(move);
    }
    case "stopMove":
      return void stage.stopMove();
    case "record":
      return stage.record();
    case "finishRecording":
      return { ok: true, steps: stage.finishRecording() };
    default:
      return { ok: false, reason: "The app did not understand that." };
  }
}

wss.on("connection", (ws: WebSocket) => {
  sockets.add(ws);
  stage.setViewers(sockets.size);
  ws.send(JSON.stringify({ type: "scene", scene: stage.scene }));
  ws.send(JSON.stringify({ type: "state", state: stage.state() }));
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let message: Op;
    try {
      message = JSON.parse(String(data)) as Op;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    perform(message)
      .then((result) => {
        if (typeof message.id === "number" && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "reply", id: message.id, result: result ?? { ok: true } }));
      })
      .catch((error: Error) => {
        if (typeof message.id === "number" && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "reply", id: message.id, result: { ok: false, reason: error instanceof MoveError ? error.message : "That did not work." } }));
        }
        if (!(error instanceof MoveError)) console.error(error);
      });
  });
  const gone = (): void => {
    sockets.delete(ws);
    stage.setViewers(sockets.size);
  };
  ws.on("close", gone);
  ws.on("error", gone);
});

coach?.on("progress", (practice) => app.broadcast({ type: "practice", practice }));

// ---- go ----------------------------------------------------------------------------

/**
 * One job and out: give the duck back its own networks. Run on the duck when
 * the app is being taken off it, so nothing there is left pointing at a file
 * that is about to go. Exits 0 when the duck is clean, 2 when it could not be asked.
 */
async function releaseBrains(): Promise<never> {
  try {
    await link.connectSocket(ROBOTD ?? "");
    const { released, problems } = await duckBrains.releaseAll();
    console.log(released === 0 && problems.length === 0 ? "The duck runs only its own networks." : `Took ${released} network${released === 1 ? "" : "s"} of yours off the duck: it is back on its own.`);
    for (const problem of problems) console.error(`Not given back: ${problem}`);
    await link.dispose().catch(() => undefined);
    process.exit(problems.length ? 1 : 0);
  } catch (error) {
    console.error(`Could not ask the duck: ${(error as Error).message}`);
    process.exit(2);
  }
}

async function main(): Promise<void> {
  if (flag("release-brains")) await releaseBrains();
  const bundler = process.env.MPD_BUILD === "onboard" || !DEV ? null : await import("vite");
  if (bundler) {
    const { createServer } = bundler;
    vite = (await createServer({ root: PROJECT_ROOT, appType: "spa", server: { middlewareMode: true, hmr: { server } } })) as unknown as typeof vite;
  } else if (!fs.existsSync(path.join(DIST, "index.html"))) {
    fail("The app has not been built yet. Run:  ./install.sh   (or: npm run build)");
  }

  await new Promise<void>((resolve) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") fail(`Port ${PORT} is already in use — is the app already running? Open http://localhost:${PORT}, or start with --port 4748.`);
      fail(`Could not start the server: ${error.message}`);
    });
    server.listen(PORT, HOST, resolve);
  });

  const local = `http://localhost:${PORT}`;
  console.log(`\n  micro-penguin-duck ${VERSION}`);
  console.log(`\n  On this computer:   ${local}`);
  for (const address of HOST === "127.0.0.1" || HOST === "localhost" ? [] : reachedAt()) {
    console.log(`  On your phone:      http://${address}:${PORT}   (code ${store.secrets.accessCode})`);
  }
  console.log(`\n  Your moves and settings live in ${DATA_DIR}`);
  console.log(ONBOARD ? `  Running on the duck: its control service is expected at ${ROBOTD}.` : "  Getting the simulated duck ready…");

  await stage.start();
  console.log("  Ready. Press Ctrl+C to stop.\n");
  void measureLibrary();
  if (ONBOARD) link.watchOnboard();
  else if (ROBOTD) link.connectSocket(ROBOTD).catch((error: Error) => console.error(`  ${error.message}`));

  if (!flag("no-open") && !ONBOARD && !process.env.MPD_NO_OPEN && process.platform === "darwin") {
    spawn("open", [local], { stdio: "ignore", detached: true }).unref();
  }
}

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  console.log("\n  Stopping…");
  for (const abort of composing) abort.abort();
  coach?.stop();
  for (const ws of sockets) ws.close(1001);
  server.close();
  await Promise.race([Promise.allSettled([link.dispose().then(() => stage.stop()), simStage?.stop(), vite?.close()]), new Promise((resolve) => setTimeout(resolve, 2500))]);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
