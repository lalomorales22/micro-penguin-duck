// Getting a network from the Hugging Face Hub.
//
// People publish Microduck policies there as small model repos: a policy.onnx
// with a manifest.json beside it that says how to run it (shared/robot/
// manifest.ts). This file finds such repos, reads what one says about itself,
// and downloads the network. What the app then does with it is decided in
// `decide` below, by the same reading of a manifest the robot's own tools have
// (pollen-robotics/microduck docs/policy-manifest.md).
//
// The rules this client keeps:
//   - it only ever reads public repos, and never sends a token or a cookie;
//   - it talks to huggingface.co and to the hosts huggingface.co itself hands
//     a download to (*.huggingface.co, *.hf.co), over https, and nowhere else;
//   - a download is pinned to the commit that was looked at, and is cut off at
//     a size no Microduck policy comes near;
//   - everything a repo says (names, descriptions, notes) is text to show, and
//     is never acted on.

import { parseManifest, ManifestError, type Mode, type PolicyEntry } from "../../shared/robot/manifest.ts";
import { OFFICIAL_SET } from "../../shared/robot/official-policies.ts";
import type { LayoutName } from "../../shared/robot/spec.ts";
import { SKILL_SECONDS, slotJob, type Job, type Origin, type PolicyHint } from "./policies.ts";

export class HubError extends Error {}

const HUB = "https://huggingface.co";
const AGENT = "micro-penguin-duck";
/** A Microduck policy is about 1 MB, one with a large memory a few; 6 MB is also the most a duck is sent. */
export const MAX_NETWORK = 6 * 1024 * 1024;
const MAX_MANIFEST = 256 * 1024;
const MAX_LISTING = 6 * 1024 * 1024;
const MAX_HOPS = 5;
const HITS = 10;

const OWNER = "[A-Za-z0-9][A-Za-z0-9._-]{0,95}";
const REPO = new RegExp(`^${OWNER}/${OWNER}$`);
const REVISION = /^[A-Za-z0-9._-]{1,64}$/;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** A path inside a repo this client will ask for: plain names, no climbing out. */
const safePath = (path: string): boolean => path.length <= 300 && path.split("/").every((part) => SEGMENT.test(part) && !part.includes(".."));
const folderOf = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

const OFFLINE = "Hugging Face could not be reached. Check that this computer is online, then try again.";

/** What somebody typed or pasted, taken apart. */
export interface RepoRef {
  repo: string;
  /** A branch, tag or commit, when one was named. */
  revision?: string;
  /** A network file, or a folder to look in, when one was named. */
  path?: string;
}

/** Whether a line of text names a repo (as opposed to words to search for). */
export function looksLikeRepo(text: string): boolean {
  const line = text.trim();
  return /^(https?:\/\/)?(www\.)?(huggingface\.co|hf\.co)\//i.test(line) || /^[^\s/@:]+\/[^\s/@:]+([@:]\S+)?$/.test(line);
}

/**
 * Read a repo out of what was typed: `owner/name`, a huggingface.co link (to
 * the repo, a folder in it, or a file in it), or the robot tools' own spelling
 * `owner/name@revision:file`.
 */
export function parseRepo(text: string): RepoRef {
  let line = String(text ?? "").trim().replace(/^[<"'`]+|[>"'`]+$/g, "");
  if (!line) throw new HubError("Type a repo's name, like joanfox/microduck-happy-hop, or paste its link.");
  let revision: string | undefined;
  let path: string | undefined;
  if (/^(https?:\/\/)?(www\.)?(huggingface\.co|hf\.co)\//i.test(line)) {
    let url: URL;
    try {
      url = new URL(/^https?:\/\//i.test(line) ? line : `https://${line}`);
    } catch {
      throw new HubError("That link could not be read. Paste the address of the repo's page on Hugging Face.");
    }
    const parts = url.pathname.split("/").filter(Boolean).map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
    if (parts[0] === "spaces") {
      throw new HubError("That is a Space: an app that runs on Hugging Face, not a repo with a network in it. Networks are in model repos; a Space usually links to the ones it shows.");
    }
    if (parts[0] === "datasets") throw new HubError("That is a dataset, not a repo with a network in it. Networks are in model repos.");
    if (parts[0] === "models") parts.shift();
    if (parts.length < 2) throw new HubError("That link is to a person or a group, not to one repo. Open the repo you want and paste its link.");
    line = `${parts[0]}/${parts[1]}`;
    if (parts.length >= 4 && (parts[2] === "tree" || parts[2] === "blob" || parts[2] === "resolve")) {
      revision = parts[3];
      const rest = parts.slice(4).join("/");
      // A link to a file that is not a network (the README, the manifest) still says which folder is meant.
      if (rest) path = parts[2] === "tree" || /\.onnx$/i.test(rest) ? rest : folderOf(rest) || undefined;
    }
  } else {
    const file = line.indexOf(":");
    if (file > 0) {
      path = line.slice(file + 1).trim() || undefined;
      line = line.slice(0, file);
    }
    const at = line.indexOf("@");
    if (at > 0) {
      revision = line.slice(at + 1).trim() || undefined;
      line = line.slice(0, at);
    }
    line = line.trim();
  }
  if (!REPO.test(line)) throw new HubError("A repo is named owner/name, like joanfox/microduck-happy-hop. Paste the name or the link from its page.");
  if (revision !== undefined && !REVISION.test(revision)) throw new HubError("That link names a version this app cannot read. Paste the link to the repo's front page instead.");
  if (revision === "main") revision = undefined;
  if (path !== undefined && !safePath(path)) throw new HubError("That link names a file this app cannot read. Paste the link to the repo's front page instead.");
  return { repo: line, revision, path };
}

/** A repo, as far as this app cares. */
export interface HubRepo {
  repo: string;
  /** The commit everything below was read at. */
  revision: string;
  license: string | null;
  likes: number;
  downloads: number;
  updated: string | null;
  tags: string[];
  /** The files that could be networks, with their sizes when the Hub says. */
  networks: { path: string; bytes: number | null }[];
  /** Every manifest.json in it. */
  manifests: string[];
}

/** What a manifest says about one network, with the things the parsed entry does not keep. */
export interface Said {
  entry: PolicyEntry;
  /** It gives the network a name of its own (the parsed entry falls back to the file's). */
  named: boolean;
  /** The family it claims, when it states the network's sizes. */
  layout: LayoutName | null;
  /** It says outright who ends it (kind). */
  statedKind: boolean;
  statedMode: Mode | null;
  /** The Arena event it was entered in (every Arena entry is a way of moving); "" when it does not name one; null when it is no Arena entry. */
  arena: string | null;
  /** The author's note for each of the three command numbers, when written that way. */
  axes: string[] | null;
}

/** One search result. */
export interface HubHit {
  repo: string;
  likes: number;
  downloads: number;
  license: string | null;
  /** The name its manifest gives it. */
  name: string | null;
  description: string | null;
  /** What kind of thing it is, in a few words; null when its page does not say. */
  what: string | null;
  networks: number;
}

export interface HubOptions {
  /** Where the Hub is. Tests point this at a stand-in on this computer. */
  base?: string;
  fetch?: typeof fetch;
}

class TooLarge extends HubError {}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
/** Text a repo wrote about itself, cut to a length a page can show. */
const shown = (text: string | undefined, most: number): string | null => {
  const tidy = (text ?? "").replace(/\s+/g, " ").trim();
  return tidy ? (tidy.length > most ? `${tidy.slice(0, most - 1).trimEnd()}…` : tidy) : null;
};

export class Hub {
  readonly #base: URL;
  readonly #fetch: typeof fetch;
  readonly #real: boolean;

  constructor(options: HubOptions = {}) {
    this.#base = new URL(options.base ?? HUB);
    this.#real = options.base === undefined;
    this.#fetch = options.fetch ?? fetch;
  }

  /** The page of a repo, for a link. Built here, never taken from what a repo says. */
  static page(repo: string): string {
    return REPO.test(repo) ? `${HUB}/${repo}` : HUB;
  }

  /** Repos that match some words, most liked first. No words: the most liked of all. */
  async search(query: string): Promise<HubHit[]> {
    const words = String(query ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word && word !== "microduck").slice(0, 6);
    const q = new URLSearchParams({ search: ["microduck", ...words].join(" "), filter: "onnx", sort: "likes", direction: "-1", limit: String(HITS), full: "true" });
    const list = await this.#json(`/api/models?${q}`);
    if (!Array.isArray(list)) throw new HubError("Hugging Face answered with something this app could not read.");
    const repos = list.map((item) => this.#repo(item)).filter((repo): repo is HubRepo => repo !== null).slice(0, HITS);
    return Promise.all(repos.map(async (repo) => {
      const main = mainNetwork(repo);
      // One slow or broken manifest must not hold up the list.
      const said = main ? await this.said(repo, main.path, 6_000).catch(() => null) : null;
      return {
        repo: repo.repo,
        likes: repo.likes,
        downloads: repo.downloads,
        license: repo.license,
        name: said?.named ? shown(said.entry.name, 60) : null,
        description: shown(said?.entry.description, 220),
        what: repo.networks.length > 1 && !said ? `${repo.networks.length} networks` : said ? whatItIs(said) : null,
        networks: repo.networks.length,
      };
    }));
  }

  /** Look at one repo: which commit, which licence, which files. */
  async look(ref: RepoRef): Promise<HubRepo> {
    if (!REPO.test(ref.repo)) throw new HubError("A repo is named owner/name.");
    const revision = ref.revision && REVISION.test(ref.revision) ? `/revision/${ref.revision}` : "";
    const json = await this.#json(`/api/models/${ref.repo}${revision}?blobs=true`, (status) =>
      status === 404 && revision
        ? `${ref.repo} has no version called ${ref.revision}. Paste the link to the repo's front page instead.`
        : `There is no public model repo called ${ref.repo} on Hugging Face. Check the spelling. A private repo cannot be read: this app never signs in.`);
    if (isObject(json) && (json.private === true || json.disabled === true)) {
      throw new HubError(`${ref.repo} is not open to the public, so this app cannot read it.`);
    }
    const repo = this.#repo(json);
    if (!repo || repo.repo.toLowerCase() !== ref.repo.toLowerCase()) throw new HubError("Hugging Face answered with something this app could not read.");
    return repo;
  }

  /**
   * What the repo's manifest says about one of its networks, or null when no
   * manifest describes it. A manifest in a folder describes the networks in
   * that folder: a single-policy one its policy.onnx (or the only network
   * there), a set the files it names.
   */
  async said(repo: HubRepo, path: string, timeoutMs = 20_000): Promise<Said | null> {
    const folder = folderOf(path);
    const beside = folder ? `${folder}/manifest.json` : "manifest.json";
    if (!repo.manifests.includes(beside)) return null;
    const got = await this.#get(this.#file(repo, beside), MAX_MANIFEST, timeoutMs).catch((error: unknown) => {
      if (error instanceof TooLarge) return null;
      throw error;
    });
    if (!got || got.status !== 200) return null;
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(got.bytes));
    } catch {
      return null;
    }
    let manifest;
    try {
      manifest = parseManifest(json);
    } catch (error) {
      // A claim that is present and wrong: this is not a network for a Microduck.
      if (error instanceof ManifestError) throw new HubError(`This app cannot use that repo. Its manifest says: ${error.message}.`);
      return null;
    }
    const raw = json as Record<string, unknown>;
    const file = baseOf(path);
    let entry: PolicyEntry | undefined;
    let rawEntry: Record<string, unknown> = raw;
    if (manifest.isSet) {
      const at = manifest.policies.findIndex((p) => p.file === file);
      if (at < 0) return null;
      entry = manifest.policies[at];
      rawEntry = (raw.policies as unknown[]).filter(isObject).find((item) => item.file === file) ?? {};
    } else {
      const here = repo.networks.filter((network) => folderOf(network.path) === folder);
      if (file !== "policy.onnx" && here.length !== 1) return null;
      entry = manifest.policies[0];
    }
    const command = isObject(rawEntry.command) ? rawEntry.command : {};
    const axes = Array.isArray(command.twist) && command.twist.length === 3 && command.twist.every((note) => typeof note === "string")
      ? (command.twist as string[]).map((note) => shown(note, 160) ?? "")
      : null;
    const mode = typeof rawEntry.mode === "string" ? rawEntry.mode.trim() : "";
    const arena = isObject(rawEntry.arena) ? rawEntry.arena : isObject(raw.arena) ? raw.arena : null;
    const event = typeof arena?.event === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(arena.event) ? arena.event.toLowerCase() : "";
    return {
      entry,
      named: typeof rawEntry.name === "string" && rawEntry.name.trim() !== "",
      layout: typeof raw.obs_len === "number" || typeof raw.action_len === "number" ? manifest.layout : null,
      statedKind: typeof rawEntry.kind === "string" && ["episodic", "perpetual", "scripted"].includes(rawEntry.kind.trim()),
      statedMode: mode === "roller" || mode === "walk" ? mode : null,
      arena: arena || repo.tags.includes("microduck-arena") ? event : null,
      axes,
    };
  }

  /** Download one network, at the commit the repo was looked at. */
  async download(repo: HubRepo, path: string): Promise<Uint8Array> {
    if (!safePath(path) || !/\.onnx$/i.test(path)) throw new HubError("That is not a network file.");
    let got;
    try {
      got = await this.#get(this.#file(repo, path), MAX_NETWORK, 90_000);
    } catch (error) {
      if (error instanceof TooLarge) {
        throw new HubError(`That file is larger than ${Math.round(MAX_NETWORK / 1e6)} MB. A Microduck policy is about 1 MB, so this is something else.`);
      }
      throw error;
    }
    if (got.status === 401 || got.status === 403) {
      throw new HubError(`${repo.repo} asks visitors to sign in or accept its terms before its files can be read, which this app does not do.`);
    }
    if (got.status === 404) throw new HubError(`${path} is no longer in ${repo.repo}.`);
    if (got.status !== 200) throw new HubError(`Hugging Face would not hand over the file (error ${got.status}).`);
    return got.bytes;
  }

  // ── The pieces ────────────────────────────────────────────────────────────

  #file(repo: HubRepo, path: string): string {
    return `/${repo.repo}/resolve/${repo.revision}/${path}`;
  }

  /** One entry of the Hub's model listing, checked; null when it is not usable. */
  #repo(json: unknown): HubRepo | null {
    if (!isObject(json)) return null;
    const id = typeof json.id === "string" ? json.id : typeof json.modelId === "string" ? json.modelId : "";
    if (!REPO.test(id) || json.private === true || json.disabled === true) return null;
    const tags = Array.isArray(json.tags) ? json.tags.filter((tag): tag is string => typeof tag === "string" && tag.length <= 80).slice(0, 60) : [];
    const card = isObject(json.cardData) ? json.cardData : {};
    const licenseRaw = tags.find((tag) => tag.startsWith("license:"))?.slice(8) ?? (typeof card.license === "string" ? card.license : "");
    const license = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(licenseRaw) ? licenseRaw : null;
    const networks: HubRepo["networks"] = [];
    const manifests: string[] = [];
    for (const item of Array.isArray(json.siblings) ? json.siblings : []) {
      if (!isObject(item) || typeof item.rfilename !== "string" || !safePath(item.rfilename)) continue;
      const path = item.rfilename;
      if (/\.onnx$/i.test(path)) {
        const lfs = isObject(item.lfs) ? item.lfs : {};
        const size = typeof lfs.size === "number" ? lfs.size : typeof item.size === "number" ? item.size : null;
        networks.push({ path, bytes: size !== null && Number.isFinite(size) && size >= 0 ? size : null });
      } else if (baseOf(path) === "manifest.json") manifests.push(path);
    }
    networks.sort((a, b) => a.path.split("/").length - b.path.split("/").length || a.path.localeCompare(b.path));
    return {
      repo: id,
      revision: typeof json.sha === "string" && /^[0-9a-f]{40,64}$/.test(json.sha) ? json.sha : "main",
      license,
      likes: count(json.likes),
      downloads: count(json.downloads),
      updated: typeof json.lastModified === "string" && json.lastModified.length <= 40 ? json.lastModified : null,
      tags,
      networks,
      manifests,
    };
  }

  async #json(path: string, missing?: (status: number) => string): Promise<unknown> {
    const got = await this.#get(path, MAX_LISTING, 20_000);
    if (got.status === 401 || got.status === 404) throw new HubError(missing?.(got.status) ?? "Hugging Face has nothing at that address.");
    if (got.status === 429) throw new HubError("Hugging Face is asking for a pause: too many requests in a short time. Try again in a minute.");
    if (got.status !== 200) throw new HubError(`Hugging Face answered with error ${got.status}. Try again in a little while.`);
    try {
      return JSON.parse(new TextDecoder().decode(got.bytes)) as unknown;
    } catch {
      throw new HubError("Hugging Face answered with something this app could not read.");
    }
  }

  /** The Hub's own hosts, and for a download the ones it hands off to. Nothing else is ever asked. */
  #allowed(url: URL): boolean {
    if (url.protocol !== this.#base.protocol || url.username || url.password) return false;
    if (url.host === this.#base.host) return true;
    if (!this.#real || url.port) return false;
    return url.hostname.endsWith(".huggingface.co") || url.hostname.endsWith(".hf.co");
  }

  /** Fetch a path on the Hub, following its redirects by hand so each hop is checked, and stopping at `cap` bytes. */
  async #get(path: string, cap: number, timeoutMs: number): Promise<{ status: number; bytes: Uint8Array }> {
    let at = new URL(path, this.#base);
    const signal = AbortSignal.timeout(timeoutMs);
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      if (!this.#allowed(at)) throw new HubError("Hugging Face pointed the download at an address this app does not trust, so it was not followed.");
      let response: Response;
      try {
        // No cookie, no token: only what anybody on the internet can read.
        response = await this.#fetch(at, { redirect: "manual", credentials: "omit", headers: { "User-Agent": AGENT, Accept: "*/*" }, signal });
      } catch {
        throw new HubError(OFFLINE);
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const to = response.headers.get("location");
        await response.body?.cancel().catch(() => undefined);
        if (!to) throw new HubError("Hugging Face answered with a redirect that leads nowhere.");
        try {
          at = new URL(to, at);
        } catch {
          throw new HubError("Hugging Face answered with a redirect that leads nowhere.");
        }
        continue;
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        return { status: response.ok ? 204 : response.status, bytes: new Uint8Array() };
      }
      if (Number(response.headers.get("content-length")) > cap) {
        await response.body.cancel().catch(() => undefined);
        throw new TooLarge("too large");
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > cap) {
            await reader.cancel().catch(() => undefined);
            throw new TooLarge("too large");
          }
          chunks.push(value);
        }
      } catch (error) {
        if (error instanceof HubError) throw error;
        throw new HubError(OFFLINE);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { status: 200, bytes };
    }
    throw new HubError("Hugging Face sent the app round in circles. Try again in a little while.");
  }
}

/** The network a repo is about, when that is plain: its only one, or the policy.onnx at its top. */
export function mainNetwork(repo: HubRepo, within?: string): HubRepo["networks"][number] | null {
  const networks = within ? repo.networks.filter((n) => n.path === within || n.path.startsWith(`${within}/`)) : repo.networks;
  if (networks.length === 1) return networks[0];
  const top = within ? `${within}/policy.onnx` : "policy.onnx";
  return networks.find((n) => n.path === top) ?? null;
}

/**
 * The job a manifest settles by itself, by the robot's own reading of one, or
 * null when a person has to say. A policy that runs until told otherwise is a
 * pose when it says how to come back out of it; without that it could be a
 * gait or a pose, unless it is an Arena entry, which is always a gait.
 */
export function settledJob(said: Said): Job | null {
  const { entry } = said;
  const slot = slotJob(entry.slot);
  if (slot) return slot;
  if (entry.command.encoding === "posture_flag") return "sitstand";
  if (entry.command.encoding === "phase") return "groundPick";
  if (entry.kind === "perpetual") return entry.unwindS !== undefined ? "pose" : said.arena !== null ? "walk" : null;
  return said.statedKind || entry.durationS !== undefined ? "skill" : null;
}

/** What kind of thing a manifest describes, in a few words. */
export function whatItIs(said: Said): string {
  const { entry } = said;
  const job = settledJob(said);
  const wheels = said.statedMode === "roller" || /^roller/.test(said.arena ?? "") ? ", on wheels" : "";
  if (job === null) return entry.kind === "perpetual" ? "Keeps going until stopped: a way of moving, or a pose" : "Its page does not say what it is";
  const what = job === "skill" ? (entry.durationS ? `One-shot skill, ${Number(entry.durationS.toFixed(2))} s` : "One-shot skill")
    : job === "pose" ? "A pose it holds"
    : job === "sitstand" ? "Takes over sitting down and standing up"
    : job === "groundPick" ? "Takes over the bow to the floor (the pick)"
    : job === "stand" ? "Takes over getting back up"
    : "A way of moving";
  const arena = said.arena === null ? "" : said.arena ? `, made for the Arena (${said.arena})` : ", made for the Arena";
  return `${what}${wheels}${arena}`;
}

// ── From a repo to a network on the shelf ───────────────────────────────────

/** What the person has chosen so far. */
export interface Choices {
  path?: string;
  /** What it is, when its page does not settle that. */
  job?: "skill" | "walk" | "pose";
  /** Seconds a skill runs, or a pose is held. */
  seconds?: number;
  /** The three numbers a pose is fed while it holds. */
  command?: [number, number, number];
  mode?: Mode;
  /** What to call it, in place of the name its page gives. */
  name?: string;
}

/** What still has to be asked before a network can be put on the shelf. */
export interface HubAsk {
  repo: string;
  license: string | null;
  /** Several networks in the repo: which one. */
  files?: { path: string; bytes: number | null; name: string | null; description: string | null; what: string | null }[];
  /** The network the rest is about. */
  path?: string;
  name?: string | null;
  description?: string | null;
  /** Its page does not settle what it is: the things it could be, and the likeliest. */
  what?: { options: ("skill" | "walk" | "pose")[]; suggest: "skill" | "walk" | "pose" };
  /** How long a skill runs, when its page does not say. */
  seconds?: number;
  /** How long a pose is held, and what it is fed meanwhile. */
  hold?: { seconds: number; command: [number, number, number]; notes: string | null; axes: string[] | null };
  /** Feet or wheels, for a way of moving whose page does not say. */
  mode?: Mode;
  /** These are the networks the app already has. */
  own?: boolean;
}

export interface Plan {
  path: string;
  /** What the shelf is told (PolicyShelf.add). */
  hint: PolicyHint;
  fileName: string;
  /** Things that were assumed rather than read, to say so afterwards. */
  assumed: string[];
}

const WHEELS = /roller|skat|wheel|blade|swizzle/;
const MOVES = /walk|gait|run|sprint|veloc|locomot|skat|roller|glide|stroll|march|climb|heist|tug|hill|race|slalom|crawl|strafe|moonwalk/;
const validSeconds = (v: unknown): v is number => typeof v === "number" && v >= SKILL_SECONDS.min && v <= SKILL_SECONDS.max;
const validCommand = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 10);

/**
 * Decide how a network from a repo goes onto the shelf, from what its manifest
 * says and what the person has chosen. Answers with a plan, or with what still
 * has to be asked. Nothing the manifest leaves open is guessed silently: a
 * network that runs until stopped could be a gait or a pose, and only a person
 * reading its page can tell.
 */
export function decide(repo: HubRepo, path: string, said: Said | null, choices: Choices): { plan: Plan } | { ask: HubAsk } {
  const entry = said?.entry;
  const clues = `${repo.repo} ${path} ${entry?.name ?? ""} ${said?.arena ?? ""} ${repo.tags.join(" ")}`.toLowerCase();
  const about = { repo: repo.repo, license: repo.license, path, name: said?.named ? shown(entry?.name, 60) : null, description: shown(entry?.description, 300) };
  const wheels = WHEELS.test(clues);
  const assumed: string[] = [];

  let job: Job;
  const known = said ? settledJob(said) : null;
  if (known) job = known;
  else if (choices.job === "skill" || choices.job === "walk" || choices.job === "pose") job = choices.job;
  else {
    const runsOn = entry?.kind === "perpetual" && said?.statedKind;
    // The author's notes on the command are the best clue: a pose is switched by a flag, a gait is steered by a velocity.
    const notes = entry?.command.notes.twist ?? "";
    const poseLike = Boolean(entry?.command.active) || /flag/i.test(notes);
    const moveLike = MOVES.test(clues) || /veloc|m\/s|yaw|speed/i.test(notes);
    return {
      ask: {
        ...about,
        what: { options: runsOn ? ["walk", "pose"] : ["skill", "walk", "pose"], suggest: poseLike && !moveLike ? "pose" : moveLike || runsOn ? "walk" : "skill" },
        seconds: 3,
        hold: holdAsk(said),
        mode: said?.statedMode ?? (wheels ? "roller" : "walk"),
      },
    };
  }

  const hint: PolicyHint = { entry, job, suggestName: said?.named && entry ? entry.name : nameFor(repo, path) };
  // A name the person chose is theirs to keep or be told it is taken; one from the page only ever gets a number added.
  if (typeof choices.name === "string" && choices.name.trim()) hint.name = choices.name.trim();
  if (said?.layout) hint.layout = said.layout;

  if (job === "pose") {
    const command = validCommand(choices.command) ? choices.command : undefined;
    if (!validSeconds(choices.seconds) || !command) return { ask: { ...about, hold: holdAsk(said) } };
    hint.durationS = choices.seconds;
    hint.command = command;
  } else if (job === "skill") {
    if (validSeconds(choices.seconds) && !validSeconds(entry?.durationS)) hint.durationS = choices.seconds;
    else if (!validSeconds(entry?.durationS)) return { ask: { ...about, seconds: 3 } };
  }

  // A skill or a sit-stand is for either duck unless its page says otherwise; a way of moving is for one.
  if (choices.mode === "walk" || choices.mode === "roller") hint.mode = choices.mode;
  else if (said?.statedMode) hint.mode = said.statedMode;
  else if (job === "walk" || job === "stand" || job === "groundPick") {
    hint.mode = wheels ? "roller" : "walk";
    if (wheels) assumed.push("Its name says wheels, so it was taken for a duck on wheels.");
  }

  const stem = path === "policy.onnx" ? "" : `-${baseOf(path).replace(/\.onnx$/i, "")}`;
  return { plan: { path, hint, fileName: `${repo.repo.split("/")[1]}${stem}.onnx`, assumed } };
}

/** A name for a network whose page gives it none: its file's, unless that is the plain policy.onnx, then its repo's. */
function nameFor(repo: HubRepo, path: string): string {
  const stem = baseOf(path).replace(/\.onnx$/i, "");
  return /^policy$/i.test(stem) ? repo.repo.split("/")[1].replace(/^microduck[-_]/i, "") : stem;
}

function holdAsk(said: Said | null): NonNullable<HubAsk["hold"]> {
  // Where to start: what the page gives, else a raised flag when its author describes one, else zeros.
  const flag = /flag/i.test(said?.entry.command.notes.twist ?? "");
  return {
    seconds: SKILL_SECONDS.hold,
    command: said?.entry.command.active ?? (flag ? [1, 0, 0] : [0, 0, 0]),
    ...authorNotes(said),
  };
}

/** What the author wrote about the three command numbers: one note each, or one for all. */
function authorNotes(said: Said | null): { notes: string | null; axes: string[] | null } {
  return { notes: said?.axes ? null : shown(said?.entry.command.notes.twist, 300), axes: said?.axes ?? null };
}

/** The question "which of these networks", for a repo with several. */
export async function whichFile(hub: Hub, repo: HubRepo, within?: string): Promise<HubAsk> {
  const networks = (within ? repo.networks.filter((n) => n.path === within || n.path.startsWith(`${within}/`)) : repo.networks).slice(0, 40);
  const files = await Promise.all(networks.map(async (network) => {
    const said = await hub.said(repo, network.path, 8_000).catch(() => null);
    return { path: network.path, bytes: network.bytes, name: said?.named ? shown(said.entry.name, 60) : null, description: shown(said?.entry.description, 200), what: said ? whatItIs(said) : null };
  }));
  return { repo: repo.repo, license: repo.license, files, own: repo.repo === OFFICIAL_SET.repo };
}

/** Where a network came from, for its card. */
export function originOf(repo: HubRepo, path: string): Origin {
  return { repo: repo.repo, revision: repo.revision, path, license: repo.license };
}
