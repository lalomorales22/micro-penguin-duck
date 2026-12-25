// Films the demo video and takes the screenshots for the README and the
// project page, from the real app running on clean data. Nothing is mocked:
// the script moves a pointer, clicks and types the way a person would, and
// records what the app does.
//
//   ./start.sh --port 4748 --no-open --data /tmp/demo-data --name duck-remote.local
//   node scripts/pretend-duck.ts                 (only for the "flash" scene)
//   node scripts/demo.ts --url http://127.0.0.1:4748 --out docs/media
//
//   --only drive,ask     film just these scenes (the others keep their last take)
//   --prompt "…"         what to ask the model for; --expect <pattern> is what the simulator must then have measured
//   --no-assemble        film, but do not cut the takes together
//   --assemble           cut the takes on disk together without filming
//   --work <folder>      where the takes are kept between runs
//
// Each scene is filmed to its own file, so one can be retaken without the
// rest. Waiting that would bore (a model thinking, practice rounds) is cut
// between two takes or played faster, and the caption on screen says which.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import puppeteer, { type Browser, type ElementHandle, type Frame, type Page } from "puppeteer-core";

const args = process.argv.slice(2);
const opt = (name: string, fallback = ""): string => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const URL_ = opt("url", "http://127.0.0.1:4748").replace(/\/$/, "");
const OUT = path.resolve(opt("out", "docs/media"));
const WORK = path.resolve(opt("work", path.join(os.tmpdir(), "mpd-demo")));
const ONLY = opt("only") ? new Set(opt("only").split(",")) : null;
const ROOT = path.resolve(import.meta.dirname, "..");
const FFMPEG = process.env.FFMPEG ?? (fs.existsSync(path.join(os.homedir(), ".local/bin/ffmpeg")) ? path.join(os.homedir(), ".local/bin/ffmpeg") : "ffmpeg");
const FFPROBE = process.env.FFPROBE ?? FFMPEG.replace(/ffmpeg$/, "ffprobe");
const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Where the pretend duck from scripts/pretend-duck.ts listens. */
const PRETEND = { host: "127.0.0.1", port: opt("pretend-port", "2222") };
/** What the ask box is given. A small local model manages this one more often than not. */
const PROMPT = opt("prompt", "Walk forward, turn left, walk forward again, then look around");
/**
 * What the simulator must have measured for the answer to be worth filming. A
 * small model misses about as often as it hits, and the film should show a hit:
 * when the measurements say otherwise the take is refused, and you film it again.
 */
const EXPECT = opt("expect", args.includes("--prompt") ? "" : "ahead.*turned \\d+° to the left");

// The film is 1920×1080: the app in a 1280×664 window drawn one and a half times as fine, over a caption strip.
const VIEW = { width: 1280, height: 664, deviceScaleFactor: 1.5 };
const FRAME = { width: 1920, app: 996, strip: 84 };
// Three phones side by side need a wider window; it has the same shape, so it fills the same frame.
const WIDE = { width: 1480, height: 768, deviceScaleFactor: FRAME.width / 1480 };
const PHONE = { width: 390, height: 700 };

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(path.join(WORK, "stills"), { recursive: true });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ffmpeg = (...list: string[]): void => void execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...list], { stdio: ["ignore", "inherit", "inherit"] });
const lengthOf = (file: string): number => Number(execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }).trim());

// ---- a hand: a pointer you can see, moved at the speed a person moves one -----------------------

const HELPERS = `
  window.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.find = (what, scope) => {
    const root = scope ? document.querySelector(scope) : document;
    if (!root) return null;
    try { const hit = root.querySelector(what); if (hit) return hit; } catch {}
    const all = [...root.querySelectorAll('button, a, [role=tab], [role=menuitem], [role=menuitemradio], summary, label, option, h2, h3')];
    const seen = (el) => el.getClientRects().length > 0;
    const text = (el) => el.textContent.replace(/\\s+/g, ' ').trim();
    return all.find((el) => seen(el) && text(el) === what) ?? all.find((el) => seen(el) && text(el).startsWith(what)) ?? all.find((el) => seen(el) && (el.getAttribute('aria-label') ?? '').startsWith(what)) ?? null;
  };
  if (window.top === window) {
    const make = () => {
      const dot = document.createElement('div');
      dot.style.cssText = 'position:fixed;left:0;top:0;width:28px;height:28px;margin:-14px 0 0 -14px;border-radius:50%;background:rgba(18,35,58,.3);border:2.5px solid rgba(251,253,254,.95);box-shadow:0 2px 8px rgba(18,35,58,.4);pointer-events:none;z-index:2147483647;opacity:0;translate:640px 420px';
      document.documentElement.appendChild(dot);
      return dot;
    };
    window.__hand = {
      el: null,
      get dot() { return this.el && this.el.isConnected ? this.el : (this.el = make()); },
      to(x, y, ms) { const d = this.dot; d.style.transition = 'translate ' + ms + 'ms ease-in-out, opacity 180ms, background 120ms, scale 120ms'; d.style.translate = x + 'px ' + y + 'px'; },
      press(down) { const d = this.dot; d.style.background = down ? 'rgba(255,179,33,.8)' : 'rgba(18,35,58,.3)'; d.style.scale = down ? '0.8' : '1'; },
      show(on) { this.dot.style.opacity = on ? '1' : '0'; },
    };
  }
`;

interface Spot { x: number; y: number; w: number; h: number }

class Hand {
  readonly page: Page;
  /** Where things are looked for: the page itself, or a phone drawn inside it. */
  readonly frame: Frame;
  #at = { x: 640, y: 420 };
  constructor(page: Page, frame?: Frame, share?: Hand) {
    this.page = page;
    this.frame = frame ?? page.mainFrame();
    if (share) this.#at = share.#at;
  }

  /** The same hand, reaching into a phone drawn in the page. */
  into(frame: Frame): Hand {
    return new Hand(this.page, frame, this);
  }

  async handle(what: string, scope?: string): Promise<ElementHandle<Element>> {
    const end = Date.now() + 12_000;
    for (;;) {
      const found = await this.frame.evaluateHandle((what, scope) => (window as unknown as { find(what: string, scope?: string): Element | null }).find(what, scope), what, scope);
      const element = found.asElement() as ElementHandle<Element> | null;
      if (element && !(await element.evaluate((el) => (el as HTMLButtonElement).disabled === true))) return element;
      await found.dispose();
      if (Date.now() > end) throw new Error(`nothing to press called: ${what}${scope ? ` (in ${scope})` : ""}`);
      await sleep(150);
    }
  }

  /** Where something is on screen, scrolled into view first. `what` is a button's words or a CSS selector. */
  async where(what: string, scope?: string): Promise<Spot> {
    const element = await this.handle(what, scope);
    await element.evaluate(async (el) => {
      // In reach means on screen and not hidden behind the edge of a strip that scrolls sideways.
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      const inReach = r.top >= 70 && r.bottom <= innerHeight - 30 && x >= 0 && x <= innerWidth && hit !== null && (hit === el || el.contains(hit));
      if (!inReach) {
        el.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
        await new Promise((resolve) => setTimeout(resolve, 520));
      }
    });
    const box = await element.boundingBox();
    await element.dispose();
    if (!box) throw new Error(`not on screen: ${what}`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, w: box.width, h: box.height };
  }

  async glide(x: number, y: number, ms?: number): Promise<void> {
    const from = { ...this.#at };
    const far = Math.hypot(x - from.x, y - from.y);
    const time = ms ?? Math.min(620, 170 + far * 0.75);
    const steps = Math.max(3, Math.round(time / 18));
    await this.page.evaluate((x, y, ms) => (window as unknown as { __hand?: { to(x: number, y: number, ms: number): void } }).__hand?.to(x, y, ms), x, y, time);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const eased = t * t * (3 - 2 * t);
      await this.page.mouse.move(from.x + (x - from.x) * eased, from.y + (y - from.y) * eased);
      await sleep(time / steps - 3);
    }
    this.#at.x = x;
    this.#at.y = y;
  }

  async press(down: boolean): Promise<void> {
    await this.page.evaluate((down) => (window as unknown as { __hand?: { press(down: boolean): void } }).__hand?.press(down), down);
    if (down) await this.page.mouse.down();
    else await this.page.mouse.up();
  }

  async show(on: boolean): Promise<void> {
    await this.page.evaluate((on) => (window as unknown as { __hand?: { show(on: boolean): void } }).__hand?.show(on), on);
  }

  async click(what: string, scope?: string): Promise<void> {
    const at = await this.where(what, scope);
    await this.glide(at.x, at.y);
    await sleep(110);
    await this.press(true);
    await sleep(90);
    await this.press(false);
    await sleep(280);
  }

  /** Rest the pointer on something without pressing it. */
  async point(what: string, scope?: string, pause = 350): Promise<void> {
    const at = await this.where(what, scope);
    await this.glide(at.x, at.y);
    await sleep(pause);
  }

  /** Type into a field the way a person does. */
  async write(selector: string, text: string, perKey = 34): Promise<void> {
    await this.click(selector);
    await this.page.keyboard.type(text, { delay: perKey });
  }

  /** Replace what a field holds. (Select-all by keyboard does not reach a headless page on a Mac, so the field is asked.) */
  async rewrite(selector: string, text: string): Promise<void> {
    await this.click(selector);
    await this.frame.evaluate(() => (document.activeElement as HTMLInputElement | null)?.select?.());
    await sleep(160);
    await this.page.keyboard.type(text, { delay: 40 });
  }

  /** Hold a stick: fractions of its travel, right and up positive, each for a while. The holds make one gesture. */
  async stick(label: string, holds: [x: number, y: number, ms: number][]): Promise<void> {
    const at = await this.where(`[aria-label="${label}"]`);
    const reach = Math.min(at.w, at.h) * 0.36;
    await this.glide(at.x, at.y);
    await this.press(true);
    for (const [x, y, ms] of holds) {
      await this.glide(at.x + x * reach, at.y - y * reach, 240);
      await sleep(ms);
    }
    await this.glide(at.x, at.y, 140);
    await this.press(false);
    await sleep(200);
  }

  /** Wait until the page says something is so. */
  async until(test: string, limitMs = 60_000, what = test): Promise<void> {
    const end = Date.now() + limitMs;
    for (;;) {
      if (await this.frame.evaluate(`(() => { try { return !!(${test}); } catch { return false; } })()`)) return;
      if (Date.now() > end) throw new Error(`waited too long for: ${what}`);
      await sleep(200);
    }
  }

  /** Scroll so something sits near the top of its panel. */
  async reveal(what: string, scope?: string, block: ScrollLogicalPosition = "start"): Promise<void> {
    const element = await this.handle(what, scope);
    await element.evaluate(async (el, block) => {
      el.scrollIntoView({ block, behavior: "smooth" });
      await new Promise((resolve) => setTimeout(resolve, 650));
    }, block);
    await element.dispose();
  }

  go(tab: string): Promise<void> {
    return this.click(tab, "nav.tabs");
  }
}

// ---- asking the app directly, for the parts that are not on camera ------------------------------

async function api<T = Record<string, unknown>>(method: string, where: string, body?: unknown): Promise<T> {
  const response = await fetch(URL_ + where, { method, headers: body === undefined ? {} : { "Content-Type": "application/json", Origin: URL_ }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(`${method} ${where}: ${data.error ?? response.status}`);
  return data;
}

interface Boot {
  state: { ready: boolean; footwear: string; playground: string; source: string; loading?: boolean };
  moves: { id: string; name: string; gallery: string }[];
  duck: { onStage: { name: string; kind: string } | null; busy: string | null } | null;
  settings: { ai: { provider: string; ollamaModel: string }; companion: unknown };
  brains: { policies: { id: string; name: string; source: string }[]; inUse: string[] } | null;
}
const boot = (): Promise<Boot> => api<Boot>("GET", "/api/boot");

/** Wait for the duck to be standing and ready, in the given footwear and place if any. */
async function settle(want: { footwear?: string; playground?: string; source?: string } = {}, limitMs = 40_000): Promise<void> {
  const end = Date.now() + limitMs;
  for (;;) {
    const { state } = await boot();
    if (state.ready && !state.loading && (!want.footwear || state.footwear === want.footwear) && (!want.playground || state.playground === want.playground) && (!want.source || state.source === want.source)) return;
    if (Date.now() > end) throw new Error(`the duck did not get ready (${JSON.stringify(state)})`);
    await sleep(250);
  }
}

async function place(hand: Hand, label: string): Promise<void> {
  await hand.click(".place > button");
  await hand.click(label, ".place .menu");
}

/** The simulator on stage, on its feet on the open floor, standing where it starts; no sheet open. */
async function home(hand: Hand, tab = "Play"): Promise<void> {
  if ((await boot()).state.source !== "sim") await api("POST", "/api/duck/disconnect", {});
  await settle({ source: "sim" });
  await hand.page.keyboard.press("Escape");
  await hand.go("Play");
  if ((await boot()).state.footwear !== "feet") await hand.click("Feet", ".wear");
  await settle({ footwear: "feet" });
  if ((await boot()).state.playground !== "open") await place(hand, "Open floor");
  await settle({ playground: "open" });
  await hand.click("Reset", ".bottom");
  await sleep(700);
  await settle();
  if (tab !== "Play") await hand.go(tab);
  await sleep(300);
}

/** The skill the trainer scenes teach. */
const TASK = "Mjlab-BallKickLeft-Flat-MicroDuck";

interface Rl { setup: { ready: boolean }; jobs: { kind: string; state: string; error?: string | null }[]; runs: unknown[] }
/** The reinforcement-learning trainer, installed (out of shot: it is a download, not a feature). */
async function trainer(): Promise<void> {
  if ((await api<Rl>("GET", "/api/rl")).setup.ready) return;
  console.log("    installing the trainer first…");
  await api("POST", "/api/rl/install", {});
  const end = Date.now() + 15 * 60_000;
  for (;;) {
    await sleep(3000);
    const rl = await api<Rl>("GET", "/api/rl");
    if (rl.setup.ready) return;
    if (rl.jobs.at(-1)?.state === "failed") throw new Error(`the trainer could not be installed: ${rl.jobs.at(-1)?.error}`);
    if (Date.now() > end) throw new Error("the trainer took too long to install");
  }
}

/** A trained network of the user's own on the shelf: Pollen's published left kick, added the way any file is. */
const KICK = path.join(ROOT, "public/policies/official/ball_kick_left.onnx");
async function myKick(): Promise<void> {
  if ((await boot()).brains?.policies.some((p) => p.name === "my_kick")) return;
  const response = await fetch(`${URL_}/api/brains?file=ball_kick_left.onnx&name=my_kick`, { method: "POST", headers: { "Content-Type": "application/octet-stream", Origin: URL_ }, body: fs.readFileSync(KICK) });
  if (!response.ok) throw new Error(`could not put the kick on the shelf: ${await response.text()}`);
}

// ---- scenes ------------------------------------------------------------------------------------

/** The film's chapters, for the list beside it on the project page: which scenes each one covers. */
const CHAPTERS: [title: string, scenes: string[]][] = [
  ["Drive it", ["drive"]],
  ["Wheels", ["wheels"]],
  ["Ask for a move", ["who", "ask", "answer"]],
  ["Moves and galleries", ["moves"]],
  ["Practice", ["practice", "practising", "practised"]],
  ["Teach a skill", ["teach", "teaching", "taught"]],
  ["Brains", ["brains"]],
  ["A practice duck", ["duck", "send"]],
  ["Flash now", ["flash"]],
  ["On a phone", ["phones"]],
];

interface Take {
  id: string;
  caption: string;
  /** Played this many times faster than it happened. */
  speed: number;
}
interface SceneContext {
  hand: Hand;
  page: Page;
  browser: Browser;
  /** Record what `run` does. Another page can be filmed instead of the main one. */
  film(run: () => Promise<void>, other?: Page): Promise<void>;
  /**
   * Keep a picture of the page as it is now, without the pointer. From the app's own page a second picture is
   * kept of just `part` (the panel beside the duck unless told otherwise), for places too narrow to read the whole window.
   */
  still(name: string, other?: Page, part?: string): Promise<void>;
  /** Keep a picture of the duck alone on its floor, with nothing of the app around it. */
  portrait(name: string): Promise<void>;
  say(caption: string): void;
}
interface Scene {
  id: string;
  caption: string;
  speed: number;
  run(context: SceneContext): Promise<void>;
}

const scenes: Scene[] = [];
const scene = (id: string, caption: string, run: Scene["run"], speed = 1): void => void scenes.push({ id, caption, run, speed });
const takeFile = (id: string): string => path.join(WORK, `${id}.mp4`);
const noteFile = (id: string): string => path.join(WORK, `${id}.json`);
/** What one scene learned that a later one needs (how long the model took, say). */
const notes: Record<string, string | number> = fs.existsSync(path.join(WORK, "notes.json")) ? JSON.parse(fs.readFileSync(path.join(WORK, "notes.json"), "utf8")) : {};
const remember = (key: string, value: string | number): void => {
  notes[key] = value;
  fs.writeFileSync(path.join(WORK, "notes.json"), JSON.stringify(notes));
};

scene("drive", "Drive it. The simulator runs the duck’s own neural networks on real physics, fifty times a second.", async ({ hand, film, still, portrait }) => {
  await home(hand);
  // First, off camera, the picture for the top of the project page: a few steps into a walk, its track behind it.
  await hand.stick("Walk", [[0, 1, 2000], [0.9, 0.75, 1500]]);
  await sleep(900);
  await portrait("hero");
  await home(hand);
  await film(async () => {
    await hand.show(true);
    await sleep(500);
    await hand.stick("Walk", [[0, 1, 2300], [0.9, 0.75, 2100], [0, 1, 900]]);
    await sleep(350);
    await hand.click("Push", ".bottom");
    await sleep(2300);
    await place(hand, "Ball");
    await settle({ playground: "ball" });
    await sleep(600);
    await hand.click("Kick left", ".tricks");
    await sleep(3200);
  });
  await still("play");
});

scene("wheels", "Clip on the wheel add-ons and the same sticks roll it instead. Wheels have their own networks and their own moves.", async ({ hand, film, still }) => {
  await home(hand);
  await film(async () => {
    await sleep(300);
    await hand.click("Wheels", ".wear");
    await settle({ footwear: "wheels" });
    await sleep(500);
    await hand.stick("Walk", [[0, 1, 2000], [0.85, 0.7, 1700], [-0.85, 0.7, 1700], [0, 1, 700]]);
    await sleep(500);
  });
  await still("wheels");
  await hand.click("Feet", ".wear");
  await settle({ footwear: "feet" });
});

scene("who", "Choose who writes the moves: a model on your own network, Claude, or nobody. With nobody, it is a plain remote that works offline.", async ({ hand, film, still }) => {
  await home(hand, "AI");
  await api("POST", "/api/settings", { ai: { provider: "ollama" } });
  await sleep(600);
  await still("ai");
  await film(async () => {
    await hand.show(true);
    await hand.point("A model on your network", undefined, 900);
    await hand.click("Claude");
    await sleep(1500);
    await hand.click("Nobody");
    await sleep(1300);
    await hand.click("A model on your network");
    await sleep(1100);
  });
});

scene("ask", "Ask for a move in plain words. The model writes it as steps the duck understands.", async ({ hand, film }) => {
  await home(hand);
  const { settings } = await boot();
  if (settings.ai.provider !== "ollama" || !settings.ai.ollamaModel) throw new Error("the ask scene needs a local model chosen on the AI page");
  await film(async () => {
    await hand.show(true);
    await sleep(300);
    await hand.write(".ask input", PROMPT);
    await sleep(350);
    await hand.click("Make it", ".ask");
    await sleep(2400);
  });
  const began = Date.now();
  await hand.until("document.querySelector('.sheet[role=dialog]') || document.querySelector('.ask .notice.bad')", 260_000, "the model's answer");
  const problem = await hand.frame.evaluate(() => document.querySelector(".ask .notice.bad")?.textContent ?? "");
  if (problem) throw new Error(`the model did not manage it: ${problem}`);
  remember("waited", Math.round((Date.now() - began) / 1000) + 2);
  remember("model", settings.ai.ollamaModel);
  const measured = await hand.frame.evaluate(() => (document.querySelector(".sheet .facts")?.textContent ?? "").replace(/\s+/g, " ").trim());
  console.log(`    ${measured}`);
  if (EXPECT && !new RegExp(EXPECT, "i").test(measured)) throw new Error(`the model's move is not what was asked for: film the scene again (wanted /${EXPECT}/)`);
});

scene("answer", "", async ({ hand, film, still, say }) => {
  if (!(await hand.frame.evaluate(() => document.querySelector(".sheet[role=dialog]") !== null))) throw new Error("film the ask scene first: its answer must be on screen");
  say(`${notes.waited ?? "Some"} seconds later on this laptop (the wait is cut): its move, already tried in the simulator, with the path it measured.`);
  await sleep(400);
  await still("ask", undefined, ".sheet[role=dialog]");
  const seconds = await hand.frame.evaluate(() => Number(/in ([\d.]+) s/.exec(document.querySelector(".sheet .facts")?.textContent ?? "")?.[1] ?? 8));
  await film(async () => {
    await hand.point(".sheet .art", undefined, 1900);
    await hand.point(".sheet .steps", undefined, 1500);
    await hand.click("Save move", ".sheet");
    await sleep(900);
    await hand.click("Moves", "nav.tabs");
    await sleep(500);
    await hand.click("My moves", ".galleries");
    await sleep(500);
    await hand.click("article.move .go");
    await sleep(Math.min(11_000, seconds * 1000 + 900));
  });
});

scene("moves", "Every move is kept with the track the simulator measured. Sort them into galleries, play one, or open it and change the steps.", async ({ hand, film, still }) => {
  await home(hand, "Moves");
  await hand.click("All", ".galleries");
  await sleep(500);
  // For the picture, the rows whose moves go somewhere: their tiles show the tracks.
  await hand.frame.evaluate(() => document.querySelector('[aria-label="Open Walk a square"]')?.closest("article")?.scrollIntoView({ block: "start" }));
  await sleep(500);
  await still("moves");
  await hand.frame.evaluate(() => {
    for (const element of document.querySelectorAll("main.page, main.page *")) if (element.scrollTop > 0) element.scrollTop = 0;
  });
  await sleep(300);
  await film(async () => {
    await hand.show(true);
    await sleep(500);
    await hand.click("Starter moves", ".galleries");
    await sleep(700);
    await hand.click('[aria-label="Play Zigzag"]');
    await sleep(5200);
    await hand.click('[aria-label="Open Walk a square"]');
    await sleep(2100);
    await hand.click("Edit a copy", ".sheet");
    await sleep(2200);
    await hand.click(".step:nth-child(2) button.head");
    await sleep(2400);
  });
  await still("editor");
  await hand.click("Moves", ".editor, .page");
  await sleep(400);
  if (await hand.frame.evaluate(() => [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Discard"))) await hand.click("Discard");
});

scene("practice", "Practice is reinforcement by trial and error: the simulated duck tries the move again and again and keeps what lands closer to the goal.", async ({ hand, film }) => {
  await api("POST", "/api/practice/stop", {}).catch(() => undefined);
  await home(hand, "Train");
  await hand.click("Practise a move", ".parts");
  const { moves } = await boot();
  const square = moves.find((m) => m.name === "Walk a square");
  if (!square) throw new Error("the starter square is missing");
  await film(async () => {
    await hand.show(true);
    await sleep(900);
    await hand.reveal("Pick a move and a goal", undefined, "start").catch(() => hand.reveal("Practise another move"));
    await hand.point(".practice select", undefined, 300);
    await hand.frame.select(".practice select", square.id);
    await sleep(900);
    await hand.click("Back at the start", ".practice");
    await sleep(900);
    await hand.click("Practise", ".practice");
    await sleep(1600);
  });
}, 0.75);

scene("practising", "Twelve rounds, a little over a minute. The simulator runs the duck some forty times faster than life.", async ({ hand, film }) => {
  await hand.until("document.querySelector('.practice .panel h2')?.textContent.includes('Practising')", 20_000, "practice to begin");
  await hand.reveal(".practice .panel");
  await hand.show(false);
  await film(async () => {
    await hand.until("document.querySelector('.practice .panel h2')?.textContent.includes('after practice')", 200_000, "practice to finish");
    await sleep(2500);
  });
}, 10);

scene("practised", "The square used to end well away from where it began. Now it comes home, and the learning curve shows how it got there.", async ({ hand, film, still, say }) => {
  await hand.until("document.querySelector('.practice .panel h2')?.textContent.includes('after practice')", 200_000, "practice to finish");
  const [before, after] = await hand.frame.evaluate(() => [...document.querySelectorAll(".practice .pair figcaption")].map((el) => el.textContent?.replace(/^(Before|After)/, "").trim() ?? ""));
  if (before && after) say(`Before practice the square ended ${before}. After it: ${after}. The curve shows how it got there.`);
  await hand.reveal(".practice .panel");
  await still("practice");
  await film(async () => {
    await hand.show(true);
    await hand.point(".practice .pair figure:nth-child(1)", undefined, 1300);
    await hand.point(".practice .pair figure:nth-child(2)", undefined, 1300);
    await hand.reveal(".practice .plot", undefined, "center");
    const plot = await hand.where(".practice .plot svg");
    await hand.glide(plot.x - plot.w * 0.4, plot.y, 400);
    await hand.glide(plot.x + plot.w * 0.42, plot.y, 2400);
    await sleep(500);
    await hand.click("Watch it", ".practice");
    await sleep(9500);
  });
}, 1.5);

scene("teach", "New skills are taught with reinforcement learning, using Pollen’s own trainer: a crowd of simulated ducks, scored, round after round.", async ({ hand, film, still }) => {
  await trainer();
  await home(hand, "Train");
  await hand.click("Teach a skill", ".parts");
  await hand.until("document.querySelector('.teach select') !== null", 30_000, "the trainer to be found");
  await sleep(600);
  await still("teach");
  await film(async () => {
    await hand.show(true);
    await sleep(1600);
    await hand.reveal("What should it learn?");
    await hand.point(".teach select", undefined, 500);
    await hand.frame.select(".teach select", TASK);
    await sleep(1900);
    await hand.click("Try the pipeline", ".teach");
    await hand.until("document.querySelector('.teach .job') !== null", 20_000, "the run to start");
    await hand.reveal(".teach .job");
    await sleep(2200);
  });
});

scene("teaching", "A laptop can only try the pipeline: five rounds with 64 ducks. Real training is the same button on a machine with an NVIDIA graphics card, or on rented ones.", async ({ hand, film, still }) => {
  await hand.until("document.querySelector('.teach .job') !== null", 20_000, "a run in progress: film the teach scene first");
  await hand.reveal(".teach .job");
  await hand.show(false);
  await film(async () => {
    await hand.until("document.querySelector('.teach .job [role=progressbar]') !== null || document.querySelector('.teach .job') === null", 400_000, "the first round");
    await still("teaching");
    await hand.until("document.querySelector('.teach .job') === null", 900_000, "the run to finish");
    await sleep(3000);
    const failed = await hand.frame.evaluate(() => document.querySelector(".teach .notice.bad")?.textContent ?? "");
    if (failed) throw new Error(`the trainer failed: ${failed}`);
    await hand.reveal("Finished runs", undefined, "center");
    await hand.click("Make a brain", ".teach");
    await hand.until("document.querySelector('.teach .job') !== null", 20_000, "the export to start");
    await hand.reveal(".teach .job");
    await hand.until("document.querySelector('.teach .job') === null", 400_000, "the export to finish");
    await sleep(3000);
  });
}, 5);

scene("taught", "Five rounds teach it nothing yet, but the whole chain is proven: train, export, and a new brain on the shelf.", async ({ hand, film }) => {
  await hand.go("Train");
  await hand.click("Teach a skill", ".parts");
  await sleep(500);
  await film(async () => {
    await hand.show(true);
    await hand.reveal(".teach .notice.good", undefined, "center").catch(() => undefined);
    await sleep(2200);
    await hand.click("Brains", ".parts");
    await hand.until("document.querySelector('.brains .brain') !== null", 15_000, "the new brain on the shelf");
    await hand.point(".brains .brain", undefined, 2800);
  });
});

/** The shelf row of the kick the film adds. */
const MY_KICK = ".brains .brain:has(.name[data-name='my_kick'])";

scene("brains", "A network trained elsewhere goes on the same shelf: choose the file, give its button a name, and try it on the simulated duck.", async ({ hand, film, still, page }) => {
  await home(hand);
  await place(hand, "Ball");
  await settle({ playground: "ball" });
  for (const mine of (await boot()).brains?.policies.filter((p) => p.name === "my_kick") ?? []) await api("POST", "/api/brains/remove", { id: mine.id });
  await hand.go("Train");
  await hand.click("Brains", ".parts");
  await sleep(600);
  await film(async () => {
    await hand.show(true);
    await sleep(900);
    await hand.reveal("Add a network file");
    await hand.point(".brains input[type=file]", undefined, 500);
    const picker = (await page.$(".brains input[type=file]")) as ElementHandle<HTMLInputElement>;
    await picker.uploadFile(KICK);
    await sleep(900);
    await hand.write('.brains .about input[placeholder="my_kick"]', "my_kick");
    await sleep(400);
    await hand.click("Add to my shelf", ".brains");
    await hand.until("[...document.querySelectorAll('.brains .brain .name')].some((el) => el.textContent.trim() === 'my_kick')", 20_000, "the network to reach the shelf");
    await hand.reveal(MY_KICK, undefined, "center");
    await sleep(1700);
    await hand.click("Try it", MY_KICK);
    await sleep(4200);
  });
});

scene("duck", "No duck on the desk yet? The practice duck speaks the real robot’s wire format, so the whole link is rehearsed before the hardware arrives.", async ({ hand, film, still }) => {
  await home(hand, "Duck");
  await sleep(500);
  await still("duck");
  await film(async () => {
    await hand.show(true);
    await sleep(1300);
    await hand.reveal("A practice duck", undefined, "center");
    await sleep(500);
    await hand.click("Put it on stage");
    await settle({ source: "duck" });
    await hand.reveal("section.who", undefined, "start");
    await sleep(1900);
    await hand.click("Drive it", "section.who");
    await sleep(700);
    await hand.stick("Walk", [[0, 1, 1900], [-0.9, 0.7, 1500]]);
    await hand.click("Kick right", ".tricks");
    await sleep(2400);
  });
});

scene("send", "Send a brain to the duck and it becomes a button on its remote. Moves travel the same way.", async ({ hand, film, still }) => {
  await myKick();
  if ((await boot()).state.source !== "duck") await api("POST", "/api/duck/practice", {});
  await settle({ source: "duck" });
  await api("POST", "/api/duck/brains/remove", { all: true }).catch(() => undefined);
  await hand.go("Train");
  await hand.click("Brains", ".parts");
  await hand.until("document.querySelector('.brains .brain') !== null", 15_000, "the shelf");
  await film(async () => {
    await hand.show(true);
    await hand.reveal(MY_KICK, undefined, "center");
    await sleep(1100);
    await hand.click("Send to", MY_KICK);
    await hand.until(`document.querySelector("${MY_KICK} .notice") !== null`, 30_000, "the duck's answer");
    await sleep(2300);
    await hand.go("Play");
    await sleep(700);
    await hand.click("My kick", ".tricks");
    await sleep(3000);
  });
  await hand.go("Train");
  await sleep(700);
  await still("brains");
  await api("POST", "/api/duck/brains/remove", { all: true }).catch(() => undefined);
  await api("POST", "/api/duck/disconnect", {});
  await settle({ source: "sim" });
});

scene("flash", "Flash now, rehearsed here against a pretend duck on this computer: check it, put the app on it, confirm it answers. Not yet run on a real Microduck.", async ({ hand, film, still }) => {
  await home(hand, "Duck");
  await hand.reveal("Flash now: put this app on your duck");
  await sleep(400);
  const title = "document.querySelector('section.job h4')?.textContent.trim()";
  await film(async () => {
    await hand.show(true);
    await sleep(700);
    await hand.rewrite('input[aria-label="The duck\'s address"]', PRETEND.host);
    await hand.click("Login details");
    await hand.rewrite('input[placeholder="22"]', PRETEND.port);
    await sleep(400);
    await hand.click("Check the duck");
    await hand.until("document.querySelector('section.job') !== null", 20_000, "the check to start");
    await hand.reveal("section.job");
    await hand.until(`${title} === 'Checking the duck'`, 120_000, "the check to finish");
    if (await hand.frame.evaluate(() => /identity key/.test(document.querySelector("section.job .notice")?.textContent ?? ""))) {
      // A pretend duck is a new duck every time it starts, and the app remembers the last one at this
      // address. Only a retake on used data comes here: answer the way the app asks.
      await hand.click("It was reset or updated");
      await hand.click("Check the duck");
      await hand.until(`${title} === 'Checking the duck…'`, 10_000, "the second check to start");
      await hand.until(`${title} === 'Checking the duck'`, 120_000, "the second check to finish");
    }
    await hand.until("[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Install on the duck' && !b.disabled)", 5_000, "the check to pass");
    await hand.reveal("section.job .notice", undefined, "center");
    await sleep(2200);
    await hand.click("Install on the duck");
    await hand.until(`${title}.startsWith('Installing')`, 20_000, "the install to start");
    await hand.reveal("section.job");
    await hand.until(`${title} === 'Installing on the duck'`, 240_000, "the install to finish");
    await hand.reveal("section.job .notice", undefined, "center");
    await sleep(3400);
  });
  const said = await hand.frame.evaluate(() => document.querySelector("section.job .notice")?.textContent ?? "");
  if (!/is on the duck/.test(said)) throw new Error(`the install did not finish well: ${said}`);
  await still("flash");
}, 1.5);

scene("phones", "The same app on your phone: scan the code on the Duck page. Every screen shows the same duck, so one can drive while another picks the moves.", async ({ browser, film, still }) => {
  await api("POST", "/api/duck/disconnect", {}).catch(() => undefined);
  await settle({ source: "sim", footwear: "feet" });
  const page = await ownPage(browser, WIDE, phonesPage(["#play", "#moves", "#train"]));
  try {
    const top = new Hand(page);
    const frames: Frame[] = [];
    for (const element of await page.$$("iframe")) frames.push((await element.contentFrame())!);
    for (const frame of frames) await frame.waitForFunction("document.querySelector('nav.tabs') !== null", { timeout: 30_000 });
    await sleep(3500);
    const [play, moves, train] = frames.map((frame) => top.into(frame));
    await moves.click("Starter moves", ".galleries");
    await train.click("Practise a move", ".parts").catch(() => undefined);
    await sleep(600);
    await still("phones", page);
    await film(async () => {
      await top.show(true);
      await sleep(700);
      await play.stick("Walk", [[0, 1, 2200], [0.9, 0.7, 1800]]);
      await play.click("Kick left", ".tricks");
      await sleep(2300);
      await moves.click('[aria-label="Play Happy wiggle"]');
      await sleep(5200);
    }, page);
  } finally {
    await page.close();
  }
});

// ---- pages of our own, served from the app's address so its type and its frames are allowed -------

async function ownPage(browser: Browser, viewport: { width: number; height: number; deviceScaleFactor: number }, html: string): Promise<Page> {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  await page.setRequestInterception(true);
  page.on("request", (request) => {
    if (request.url() === `${URL_}/__demo`) void request.respond({ status: 200, contentType: "text/html; charset=utf-8", body: html });
    else void request.continue();
  });
  await page.evaluateOnNewDocument(HELPERS);
  page.on("pageerror", (error) => console.error(`  page error: ${(error as Error).message}`));
  await page.goto(`${URL_}/__demo`, { waitUntil: "load" });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return page;
}

let appCss = "";
async function sheet(): Promise<string> {
  if (!appCss) appCss = /href="(\/assets\/[^"]+\.css)"/.exec(await (await fetch(`${URL_}/`)).text())?.[1] ?? "";
  return appCss ? `<link rel="stylesheet" href="${appCss}">` : "";
}

const phonesPage = (hashes: string[]): string => `<!doctype html><meta charset="utf-8"><title>phones</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: radial-gradient(120% 90% at 50% 0%, #fbfdfe 0%, #e9f3f7 55%, #d5e6ee 100%); }
  .row { height: 100%; display: flex; align-items: center; justify-content: center; gap: 58px; }
  .phone { width: ${PHONE.width}px; height: ${PHONE.height}px; border: 11px solid #12233a; border-radius: 44px; overflow: hidden; background: #12233a; box-shadow: 0 26px 60px -18px rgba(18, 35, 58, .5), 0 2px 0 rgba(255, 255, 255, .5) inset; }
  iframe { width: 100%; height: 100%; border: 0; display: block; border-radius: 33px; background: #e9f3f7; }
</style>
<div class="row">${hashes.map((hash) => `<div class="phone"><iframe src="/${hash}" title="${hash.slice(1)}"></iframe></div>`).join("")}</div>`;

const cardPage = async (body: string): Promise<string> => `<!doctype html><meta charset="utf-8"><title>card</title>${await sheet()}
<style>
  html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: #12233a; color: #fbfdfe; }
  body { display: grid; place-items: center; font-family: var(--text, system-ui); }
  .strip { margin: 0; width: 100%; height: 100%; box-sizing: border-box; display: flex; align-items: center; justify-content: center; gap: 18px; padding: 0 44px; text-align: center; text-wrap: balance;
    font-family: var(--display, system-ui); font-variation-settings: "wdth" 92; font-weight: 600; font-size: 30px; line-height: 1.16; letter-spacing: -0.005em; }
  .x { flex: none; font-size: 20px; font-weight: 700; padding: 5px 13px; border-radius: 999px; background: #ffb321; color: #12233a; white-space: nowrap; }
  .card { display: grid; justify-items: center; gap: 26px; text-align: center; padding: 0 120px; }
  .card img { width: 190px; height: 190px; border-radius: 44px; box-shadow: 0 18px 50px rgba(0, 0, 0, .35); }
  .card h1 { margin: 0; font-family: var(--display, system-ui); font-variation-settings: "wdth" 84; font-weight: 800; font-size: 124px; line-height: 0.96; letter-spacing: -0.025em; }
  .card p { margin: 0; max-width: 30ch; font-size: 44px; line-height: 1.22; color: #c9dde6; text-wrap: balance; }
  .card .where { font-family: var(--display, system-ui); font-variation-settings: "wdth" 92; font-weight: 650; font-size: 40px; color: #ffb321; max-width: none; }
  .card small { font-size: 28px; line-height: 1.3; color: #9db6c4; max-width: 52ch; text-wrap: balance; }
</style>${body}`;

// ---- filming and cutting it together --------------------------------------------------------------

async function open(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await page.setViewport(VIEW);
  await page.evaluateOnNewDocument(HELPERS);
  page.on("pageerror", (error) => console.error(`  page error: ${(error as Error).message}`));
  await page.goto(`${URL_}/#play`, { waitUntil: "networkidle2" });
  await page.waitForFunction("document.querySelector('nav.tabs') !== null", { timeout: 30_000 });
  await sleep(2500);
  return page;
}

/** Where an element is on the page, for a picture of only that. */
async function boxOf(page: Page, selector: string): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return page.evaluate((query) => {
    const box = document.querySelector(query)?.getBoundingClientRect();
    return box && box.width > 0 && box.height > 0 ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
  }, selector);
}

async function filmScenes(browser: Browser): Promise<void> {
  const page = await open(browser);
  const hand = new Hand(page);
  for (const item of scenes) {
    if (ONLY && !ONLY.has(item.id)) continue;
    console.log(`  filming ${item.id}…`);
    let caption = item.caption;
    let filmed = false;
    const began = Date.now();
    await item.run({
      hand,
      page,
      browser,
      say: (text) => (caption = text),
      still: async (name, other, part = "main.page") => {
        const target = other ?? page;
        await target.evaluate(() => (window as unknown as { __hand?: { show(on: boolean): void } }).__hand?.show(false));
        await sleep(250);
        await target.screenshot({ path: path.join(WORK, "stills", `${name}.png`) as `${string}.png` });
        if (other) return;
        const box = await boxOf(page, part);
        if (box) await page.screenshot({ path: path.join(WORK, "stills", `${name}-panel.png`) as `${string}.png`, clip: box, captureBeyondViewport: false });
      },
      portrait: async (name) => {
        await page.evaluate(() => (window as unknown as { __hand?: { show(on: boolean): void } }).__hand?.show(false));
        const hide = await page.addStyleTag({ content: "section.view > :not(.stage), section.view .stage > :not(canvas) { visibility: hidden !important; }" });
        await sleep(200);
        const box = await boxOf(page, "section.view canvas");
        if (!box) throw new Error("the duck's picture is not on this page");
        await page.screenshot({ path: path.join(WORK, "stills", `${name}.png`) as `${string}.png`, clip: box, captureBeyondViewport: false });
        await hide.evaluate((style) => style.remove());
      },
      film: async (run, other) => {
        const file = takeFile(item.id);
        fs.rmSync(file, { force: true });
        const recording = await (other ?? page).record({ path: file, fps: 30, maxWidth: FRAME.width, maxHeight: FRAME.app });
        try {
          await run();
        } finally {
          await recording.stop();
        }
        filmed = true;
      },
    });
    if (!filmed) throw new Error(`scene ${item.id} filmed nothing`);
    fs.writeFileSync(noteFile(item.id), JSON.stringify({ id: item.id, caption, speed: item.speed } satisfies Take));
    console.log(`    ${((Date.now() - began) / 1000).toFixed(1)} s`);
  }
  await page.close();
}

/** Phone-sized pictures of the main pages, for the README. */
async function phoneStills(browser: Browser): Promise<void> {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 780, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.evaluateOnNewDocument(HELPERS);
  for (const tab of ["play", "moves", "train", "duck"]) {
    // A new address each time: changing only the part after # would leave the page where it was.
    await page.goto("about:blank");
    await page.goto(`${URL_}/#${tab}`, { waitUntil: "networkidle2" });
    await page.waitForFunction("document.querySelector('nav.tabs') !== null", { timeout: 30_000 });
    await sleep(2200);
    await page.screenshot({ path: path.join(WORK, "stills", `phone-${tab}.png`) as `${string}.png` });
  }
  await page.close();
}

/** The caption strips and the two title cards, drawn by the browser in the app's own type. */
async function cards(browser: Browser, takes: Take[]): Promise<void> {
  const strip = await ownPage(browser, { width: FRAME.width, height: FRAME.strip, deviceScaleFactor: 1 }, await cardPage(`<p class="strip"></p>`));
  for (const take of takes) {
    await strip.evaluate((words, speed) => {
      const p = document.querySelector(".strip")!;
      p.textContent = words;
      if (speed > 1) {
        const badge = document.createElement("span");
        badge.className = "x";
        badge.textContent = `${speed}× speed`;
        p.append(badge);
      }
    }, take.caption, take.speed);
    await strip.screenshot({ path: path.join(WORK, `${take.id}.caption.png`) as `${string}.png` });
  }
  await strip.close();
  const full = { width: FRAME.width, height: FRAME.app + FRAME.strip, deviceScaleFactor: 1 };
  const title = await ownPage(browser, full, await cardPage(`<div class="card"><img src="/icon.svg" alt=""><h1>micro-penguin-duck</h1><p>Drive, choreograph and train a Microduck, before it arrives and after.</p></div>`));
  await title.screenshot({ path: path.join(WORK, "card-title.png") as `${string}.png` });
  await title.close();
  const end = await ownPage(browser, full, await cardPage(`<div class="card"><h1>micro-penguin-duck</h1><p class="where">github.com/lalomorales22/micro-penguin-duck</p><small>Filmed from the running app. The duck in this film is simulated: the robot model and its walking networks are Pollen Robotics’ own.</small></div>`));
  await end.screenshot({ path: path.join(WORK, "card-end.png") as `${string}.png` });
  await end.close();
}

function assemble(takes: Take[]): void {
  const encode = ["-an", "-c:v", "libx264", "-preset", "slow", "-crf", "25", "-pix_fmt", "yuv420p", "-r", "30"];
  const card = (name: string, seconds: number): string => {
    const part = path.join(WORK, `${name}.part.mp4`);
    ffmpeg("-loop", "1", "-framerate", "30", "-t", String(seconds), "-i", path.join(WORK, `${name}.png`), "-vf", `fade=t=in:st=0:d=0.35,fade=t=out:st=${seconds - 0.35}:d=0.35,format=yuv420p`, ...encode, part);
    return part;
  };
  const parts: string[] = [card("card-title", 2.8)];
  // Where each scene starts in the finished film, measured from the parts as they are made.
  let clock = lengthOf(parts[0]);
  const starts = new Map<string, number>();
  for (const take of takes) {
    const part = path.join(WORK, `${take.id}.part.mp4`);
    ffmpeg(
      "-i", takeFile(take.id), "-loop", "1", "-framerate", "30", "-i", path.join(WORK, `${take.id}.caption.png`),
      "-filter_complex", `[0:v]setpts=PTS/${take.speed},fps=30,scale=${FRAME.width}:${FRAME.app}:flags=lanczos,setsar=1[app];[1:v]fps=30,setsar=1[strip];[app][strip]vstack=inputs=2:shortest=1,format=yuv420p[out]`,
      "-map", "[out]", ...encode, part,
    );
    parts.push(part);
    starts.set(take.id, clock);
    clock += lengthOf(part);
  }
  parts.push(card("card-end", 4));
  const chapters = CHAPTERS.map(([title, ids]) => ({
    title,
    scenes: takes.filter((take) => ids.includes(take.id)).map((take) => ({ start: Math.round(starts.get(take.id)! * 10) / 10, caption: take.caption, speed: take.speed })),
  })).filter((chapter) => chapter.scenes.length).map((chapter) => ({ title: chapter.title, start: chapter.scenes[0].start, scenes: chapter.scenes }));
  fs.writeFileSync(path.join(OUT, "chapters.json"), JSON.stringify({ seconds: Math.round((clock + 4) * 10) / 10, chapters }, null, 1) + "\n");
  const list = path.join(WORK, "parts.txt");
  fs.writeFileSync(list, parts.map((part) => `file '${part.replaceAll("'", "'\\''")}'`).join("\n") + "\n");
  const film = path.join(OUT, "demo.mp4");
  ffmpeg("-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", film);
  // A still for before it plays, and a short silent loop for places that cannot play video.
  ffmpeg("-ss", "6.5", "-i", film, "-frames:v", "1", "-q:v", "3", path.join(OUT, "demo-poster.jpg"));
  const palette = path.join(WORK, "palette.png");
  const cut = ["-ss", "3.4", "-t", "10", "-i", film];
  const small = `crop=${FRAME.width}:${FRAME.app}:0:0,fps=12,scale=760:-1:flags=lanczos`;
  ffmpeg(...cut, "-vf", `${small},palettegen=max_colors=128:stats_mode=diff`, palette);
  ffmpeg(...cut, "-i", palette, "-lavfi", `${small}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`, path.join(OUT, "demo.gif"));
}

/** The pictures, made small enough to live in a repository. */
function publishStills(): void {
  const folder = path.join(WORK, "stills");
  for (const file of fs.readdirSync(folder).filter((name) => name.endsWith(".png"))) {
    ffmpeg("-i", path.join(folder, file), "-c:v", "libwebp", "-quality", "90", "-compression_level", "6", path.join(OUT, file.replace(/\.png$/, ".webp")));
  }
}

// Chrome's recorder films real pixels only when the whole browser is told its scale, not just the page.
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist", "--hide-scrollbars", "--autoplay-policy=no-user-gesture-required", "--force-color-profile=srgb", `--force-device-scale-factor=${VIEW.deviceScaleFactor}`],
});
try {
  if (!args.includes("--assemble")) await filmScenes(browser);
  if (args.includes("--phone-stills") || (!ONLY && !args.includes("--assemble"))) await phoneStills(browser);
  const takes = scenes.filter((item) => fs.existsSync(takeFile(item.id)) && fs.existsSync(noteFile(item.id))).map((item) => JSON.parse(fs.readFileSync(noteFile(item.id), "utf8")) as Take);
  if (takes.length && !args.includes("--no-assemble")) {
    await cards(browser, takes);
    assemble(takes);
    const size = (file: string): string => `${(fs.statSync(path.join(OUT, file)).size / 1e6).toFixed(1)} MB`;
    console.log(`  ${takes.length} scenes: ${path.join(OUT, "demo.mp4")} ${size("demo.mp4")}, demo.gif ${size("demo.gif")}`);
  }
  publishStills();
} finally {
  await browser.close();
}
