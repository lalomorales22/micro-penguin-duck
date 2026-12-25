// The Train page's two bigger parts, as the server sees them:
//
//   Brains          the shelf of networks: the official ones and yours. Yours
//                   can be tried in the simulator and sent to a duck.
//   Teach a skill   Pollen's own trainer (microduck_rl), installed, smoke-tested
//                   and exported from the app. Real training needs an NVIDIA
//                   card; the app says so and never starts a paid cloud run.
//
// This file is not part of the copy that runs on the duck: it needs the
// network runtime to look inside a file, and a computer to train on.
import fs from "node:fs";
import path from "node:path";
import type { Mode } from "../../shared/robot/manifest.ts";
import type { Footwear } from "../../shared/robot/spec.ts";
import type { SlotOverrides } from "../../shared/runtime/policyset.ts";
import type { App } from "../app.ts";
import { breathe, type Brains } from "../engines.ts";
import { HttpError, readBody, type Router } from "../http.ts";
import { BrainProblem, skillSettings, type BrainRequest, type DuckBrains, type DuckBrainsState } from "../robot/brains.ts";
import type { BrainResult } from "../robot/robotd.ts";
import type { Store } from "../store.ts";
import { decide, Hub, HubError, looksLikeRepo, mainNetwork, MAX_NETWORK, originOf, parseRepo, whichFile, type Choices, type HubAsk, type HubHit } from "./hub.ts";
import { PolicyShelf, ShelfError, SKILL_SECONDS, type PolicyHint, type PolicyInfo } from "./policies.ts";
import { Rl, RlError, type RlJob, type RlRun, type RlSetup } from "./rl.ts";
import { tryOut } from "./trial.ts";

/** What the Brains part shows. */
export interface BrainsView {
  policies: PolicyInfo[];
  /** Ids of your networks the simulator runs in place of the official ones. */
  inUse: string[];
}

/** What asking for a network from Hugging Face comes back with: it is on the shelf, or something has to be chosen first. */
export type HubAnswer =
  | { added: PolicyInfo; brains: BrainsView; assumed: string[] }
  | { ask: HubAsk };

export interface HubFound {
  query: string;
  hits: HubHit[];
}

export interface RlView {
  setup: RlSetup;
  jobs: RlJob[];
  runs: RlRun[];
}

export interface TrainOptions {
  router: Router;
  app: App;
  store: Store;
  dataDir: string;
  /** Networks on the duck on stage. */
  duckBrains: DuckBrains;
  /** The networks changed: build the simulated ducks again. */
  reload(): Promise<void>;
  /** Let this app into its copy on a duck: the copy's address, and the cookie that says it was let in. */
  companion(url: string, code: string): Promise<{ origin: string; cookie: string }>;
  /** Where the Hugging Face Hub is, when it is not the real one (tests). */
  hubBase?: string;
}

export interface Train {
  shelf: PolicyShelf;
  rl: Rl;
  /** Your networks for a simulated duck: every skill, and the replacements switched on. */
  brainsFor(footwear: Footwear): Promise<Brains>;
  view(): Promise<BrainsView>;
}

const JOBS = ["walk", "stand", "sitstand", "groundPick"] as const;
type Job = (typeof JOBS)[number];
const isJob = (slot: string | null): slot is Job => (JOBS as readonly string[]).includes(slot ?? "");
/** Whether a network replaces a job on this kind of duck. Standing still is only its own job on wheels. */
const fits = (info: PolicyInfo, mode: Mode): boolean => isJob(info.slot) && (info.mode === null || info.mode === mode) && (info.slot !== "stand" || mode === "roller");

export function addTrainRoutes(options: TrainOptions): Train {
  const { router, app, store, dataDir, duckBrains } = options;
  const shelf = new PolicyShelf({ dataDir });
  const rl = new Rl({ dataDir });

  const inUse = (): string[] => store.settings.brainsInUse;
  const view = async (): Promise<BrainsView> => {
    const policies = await shelf.list();
    // A network that was removed by hand is not in use any more.
    const known = inUse().filter((id) => policies.some((p) => p.id === id));
    if (known.length !== inUse().length) {
      store.settings.brainsInUse = known;
      store.saveSettings();
    }
    return { policies, inUse: known };
  };
  const changed = async (): Promise<BrainsView> => {
    const now = await view();
    app.broadcast({ type: "brains", brains: now });
    return now;
  };

  async function brainsFor(footwear: Footwear): Promise<Brains> {
    const mode: Mode = footwear === "wheels" ? "roller" : "walk";
    const policies = await shelf.list();
    const overrides: SlotOverrides = {};
    for (const id of inUse()) {
      const info = policies.find((p) => p.id === id);
      if (info && isJob(info.slot) && fits(info, mode)) overrides[info.slot] = await shelf.read(id);
    }
    return { skills: await shelf.installed(mode), overrides };
  }

  const known = (error: unknown): never => {
    if (error instanceof ShelfError || error instanceof RlError || error instanceof BrainProblem || error instanceof HubError) throw new HttpError(400, error.message);
    throw error;
  };

  // Every network is tried in the simulator on its way in, one at a time, and the result goes on its card.
  let trials: Promise<unknown> = Promise.resolve();
  const rehearse = (id: string): Promise<PolicyInfo | null> => {
    const run = trials.then(async () => shelf.tried(id, await tryOut(await shelf.installable(id), { breathe })));
    trials = run.catch(() => undefined);
    // A try-out that could not be written down is no reason to lose the network.
    return run.catch(() => null);
  };

  /** Put a network on the shelf, try it, and tell every page. */
  const shelve = async (fileName: string, bytes: Uint8Array, hint: PolicyHint): Promise<{ added: PolicyInfo; brains: BrainsView }> => {
    const info = await shelf.add(fileName, bytes, hint);
    const tried = await rehearse(info.id);
    await options.reload();
    return { added: tried ?? info, brains: await changed() };
  };

  // ---- the shelf -----------------------------------------------------------------

  router.add("GET", "/api/brains", () => view());

  // A network file, sent as it is: POST /api/brains?file=kick.onnx&name=my_kick&mode=walk&duration=0.5
  router.add("POST", "/api/brains", async (ctx) => {
    const q = ctx.url.searchParams;
    const file = path.basename(q.get("file") ?? "");
    if (!file.toLowerCase().endsWith(".onnx")) throw new HttpError(400, "Choose a network file: its name ends in .onnx.");
    const bytes = await readBody(ctx.req);
    const seconds = Number(q.get("duration"));
    const mode = q.get("mode");
    try {
      return await shelve(file, new Uint8Array(bytes), {
        name: q.get("name")?.trim() || undefined,
        mode: mode === "walk" || mode === "roller" ? mode : undefined,
        durationS: Number.isFinite(seconds) && seconds > 0 ? seconds : undefined,
        description: q.get("description")?.trim() || undefined,
      });
    } catch (error) {
      return known(error);
    }
  });

  // ---- from Hugging Face -----------------------------------------------------------
  // Both are POSTs although one only reads: each makes this computer call out, which a page elsewhere must not be able to start.

  const hub = new Hub(options.hubBase ? { base: options.hubBase } : {});
  // One at a time: two pages asking for the same network must not both find the shelf without it.
  let fetching: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = fetching.then(work);
    fetching = turn.catch(() => undefined);
    return turn;
  };

  // Repos that match some words, or the most liked ones when there are none.
  router.add("POST", "/api/hub/search", async (ctx): Promise<HubFound> => {
    const { q } = await ctx.body<{ q?: unknown }>();
    const query = typeof q === "string" ? q.trim().slice(0, 120) : "";
    try {
      return { query, hits: await hub.search(query) };
    } catch (error) {
      return known(error);
    }
  });

  // Get a network from a repo: read what it says about itself, download it, put it on the shelf and try it.
  // When its page leaves something open (which file, what it is, how long), the answer is that question instead.
  router.add("POST", "/api/hub/get", async (ctx): Promise<HubAnswer> => {
    const body = await ctx.body<{ repo?: unknown; path?: unknown; job?: unknown; seconds?: unknown; command?: unknown; mode?: unknown; name?: unknown }>();
    if (typeof body.repo !== "string" || !looksLikeRepo(body.repo)) throw new HttpError(400, "Type a repo's name, like joanfox/microduck-happy-hop, or paste its link.");
    if (body.seconds !== undefined && !(typeof body.seconds === "number" && body.seconds >= SKILL_SECONDS.min && body.seconds <= SKILL_SECONDS.max)) {
      throw new HttpError(400, `Give a length between ${SKILL_SECONDS.min} and ${SKILL_SECONDS.max} seconds.`);
    }
    if (body.command !== undefined && !(Array.isArray(body.command) && body.command.length === 3 && body.command.every((v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 10))) {
      throw new HttpError(400, "Give the three numbers it is fed while it holds. Each is between -10 and 10.");
    }
    const choices: Choices = {
      job: body.job === "skill" || body.job === "walk" || body.job === "pose" ? body.job : undefined,
      seconds: body.seconds as number | undefined,
      command: body.command as [number, number, number] | undefined,
      mode: body.mode === "walk" || body.mode === "roller" ? body.mode : undefined,
      name: typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : undefined,
    };
    const repoText = body.repo;
    const pathText = typeof body.path === "string" ? body.path.trim() : "";
    return oneAtATime(() => fromHub(repoText, pathText, choices)).catch(known);
  });

  async function fromHub(repoText: string, pathText: string, choices: Choices): Promise<HubAnswer> {
    const ref = parseRepo(repoText);
    const repo = await hub.look(ref);
    if (!repo.networks.length) throw new HubError(`${repo.repo} has no network in it (a file ending in .onnx), so there is nothing to add.`);
    // A path names a network, or a folder to look in.
    const asked = (pathText || ref.path)?.replace(/\/+$/, "");
    const inFolder = asked ? repo.networks.some((n) => n.path.startsWith(`${asked}/`)) : false;
    const network = asked ? repo.networks.find((n) => n.path === asked) ?? (inFolder ? mainNetwork(repo, asked) : null) : mainNetwork(repo);
    if (asked && !network && !inFolder) throw new HubError(`There is no network at ${asked} in ${repo.repo}.`);
    if (!network) return { ask: await whichFile(hub, repo, asked) };
    if (network.bytes !== null && network.bytes > MAX_NETWORK) {
      throw new HubError(`${network.path} is ${Math.round(network.bytes / 1e6)} MB. A Microduck policy is about 1 MB, so this is something else.`);
    }
    const decided = decide(repo, network.path, await hub.said(repo, network.path), choices);
    if ("ask" in decided) return { ask: decided.ask };
    const { plan } = decided;
    // The same network twice is a mistake, except as a pose: one network can hold several (left foot, right foot),
    // and a network held as a pose is a different thing from the same one walked with.
    const twin = plan.hint.job === "pose" ? undefined : (await shelf.list()).find((p) => !p.holds && p.origin?.repo === repo.repo && p.origin.path === network.path && p.origin.revision === repo.revision);
    if (twin) throw new HubError(`That one is already on your shelf, as “${twin.name}”. Remove it there first if you want a fresh copy.`);
    const bytes = await hub.download(repo, network.path);
    const done = await shelve(plan.fileName, bytes, { ...plan.hint, origin: originOf(repo, network.path) });
    return { ...done, assumed: plan.assumed };
  }

  router.add("POST", "/api/brains/remove", async (ctx) => {
    const { id } = await ctx.body<{ id?: string }>();
    try {
      await shelf.remove(String(id ?? ""));
    } catch (error) {
      return known(error);
    }
    store.settings.brainsInUse = inUse().filter((other) => other !== id);
    store.saveSettings();
    await options.reload();
    return { brains: await changed() };
  });

  // Run one of your networks in the simulator in place of the official one, or stop doing so.
  router.add("POST", "/api/brains/use", async (ctx) => {
    const body = await ctx.body<{ id?: string; on?: boolean }>();
    const policies = await shelf.list();
    const info = policies.find((p) => p.id === body.id);
    if (!info || info.source !== "mine") throw new HttpError(404, "That network is not on your shelf any more.");
    if (!isJob(info.slot)) throw new HttpError(400, "A skill needs no switching on: its button is on the Play page whenever the duck can do it.");
    // One network per job on each kind of duck: switching one on switches off whichever it would compete with.
    const rivals = (other: PolicyInfo): boolean => other.slot === info.slot && (other.mode === null || info.mode === null || other.mode === info.mode);
    const rest = inUse().filter((id) => id !== info.id && !policies.some((p) => p.id === id && rivals(p)));
    store.settings.brainsInUse = body.on === false ? inUse().filter((id) => id !== info.id) : [...rest, info.id];
    store.saveSettings();
    await options.reload();
    return { brains: await changed() };
  });

  // Put one of your networks on a duck: the one on stage, or the one that has this app on it.
  router.add("POST", "/api/brains/send", async (ctx) => {
    const body = await ctx.body<{ id?: string; to?: string; url?: string; code?: string }>();
    const info = (await shelf.list()).find((p) => p.id === body.id);
    if (!info || info.source !== "mine") throw new HttpError(404, "That network is not on your shelf any more.");
    const request: BrainRequest = { file: info.file, job: isJob(info.slot) ? info.slot : "skill", name: info.name, durationS: info.durationS, run: info.run };
    const bytes = await shelf.read(info.id);
    if (body.to === "stage") {
      try {
        return await duckBrains.install(request, bytes);
      } catch (error) {
        return known(error);
      }
    }
    const url = (typeof body.url === "string" && body.url.trim()) || store.settings.companion?.url;
    if (!url) throw new HttpError(400, "Put the app on your duck first (Duck, Flash now), or put the practice duck on stage to rehearse.");
    const duck = await options.companion(url, (typeof body.code === "string" && body.code.trim()) || store.secrets.accessCode);
    const query = new URLSearchParams({ file: request.file, job: request.job, name: request.name, ...(request.durationS ? { duration: String(request.durationS) } : {}) });
    // Only a skill that runs on more than the defaults says so: an older copy of the app on a duck takes the rest as before.
    if (request.run && Object.keys(skillSettings(request.run)).length) query.set("run", JSON.stringify(request.run));
    let response: Response;
    try {
      response = await fetch(`${duck.origin}/api/duck/brains?${query}`, {
        method: "POST",
        headers: { Origin: duck.origin, Cookie: duck.cookie, "Content-Type": "application/octet-stream" },
        body: Buffer.from(bytes) as unknown as BodyInit,
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new HttpError(502, `The app on the duck stopped answering at ${duck.origin} while the network was being sent.`);
    }
    const answer = (await response.json().catch(() => ({}))) as { error?: string; result?: BrainResult; state?: DuckBrainsState };
    if (!response.ok) throw new HttpError(502, `The app on the duck said: ${answer.error ?? `error ${response.status}`}`);
    return { result: answer.result, state: answer.state, url: duck.origin };
  });

  // ---- the trainer -----------------------------------------------------------------

  const rlView = async (): Promise<RlView> => ({ setup: await rl.setup(), jobs: rl.jobs(), runs: await rl.runs() });
  const exported = new Set<string>();

  rl.on("job", (job) => {
    app.broadcast({ type: "job", job });
    // A finished export goes straight onto the shelf: that is what it was for.
    if (job.kind !== "export" || job.state !== "done" || !job.result || exported.has(job.id)) return;
    exported.add(job.id);
    const file = job.result;
    void fs.promises
      .readFile(file)
      .then((bytes) => shelve(path.basename(file), new Uint8Array(bytes), {}))
      .then(({ added }) => {
        app.broadcast({ type: "note", note: { kind: "done", text: `“${added.name}” is on your shelf (Train, Brains).${added.trial ? ` ${added.trial.text}` : ""}` } });
      })
      .catch((error: Error) => app.broadcast({ type: "note", note: { kind: "warn", text: `The exported network could not be put on the shelf: ${error.message}` } }));
  });

  router.add("GET", "/api/rl", () => rlView());

  const start = (begin: (body: Record<string, unknown>) => RlJob) => async (ctx: { body<T>(): Promise<T> }): Promise<unknown> => {
    const body = await ctx.body<Record<string, unknown>>();
    try {
      const job = begin(body);
      return { job, rl: await rlView() };
    } catch (error) {
      return known(error);
    }
  };
  const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

  router.add("POST", "/api/rl/install", start(() => rl.install()));
  router.add("POST", "/api/rl/smoke", start((body) => rl.smoke(String(body.task ?? ""))));
  router.add("POST", "/api/rl/train", start((body) => rl.train(String(body.task ?? ""), { iterations: count(body.iterations), envs: count(body.envs) })));
  router.add("POST", "/api/rl/export", start((body) => rl.exportOnnx(String(body.run ?? ""), typeof body.task === "string" && body.task ? body.task : undefined)));

  router.add("POST", "/api/rl/stop", async (ctx) => {
    const { id } = await ctx.body<{ id?: string }>();
    try {
      rl.stop(String(id ?? ""));
    } catch (error) {
      return known(error);
    }
    return { rl: await rlView() };
  });

  // The words to type for a full run on rented GPUs. The app never runs them: they cost money.
  router.add("POST", "/api/rl/cloud", async (ctx) => {
    const { task } = await ctx.body<{ task?: string }>();
    try {
      return rl.cloudCommand(String(task ?? ""));
    } catch (error) {
      return known(error);
    }
  });

  return { shelf, rl, brainsFor, view };
}
