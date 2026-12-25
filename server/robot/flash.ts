// "Flash now": putting this app on the duck.
//
// The stock robot keeps its own software on a read-only, signed system; only
// /var/lib/robot survives a restart. So nothing here replaces or patches
// anything Pollen ships. The installer copies one self-contained program into
// /var/lib/robot/micro-penguin-duck and starts it as a small service that
// talks to the robot's own control socket — the same door Pollen's tools use.
// Stopping the service (or restarting the duck, by default) undoes it.
//
// It needs a shell on the duck: the `microduck` account over SSH, which the
// robot opens on Wi-Fi for 30 minutes after its face RESET pinhole is held for
// five seconds (or always, on the USB-C inside the head: 192.168.42.1).
//
// The steps follow notes/research/research-os-flashing-updates.md, section 9,
// tier 1. NONE OF THIS HAS RUN ON A REAL DUCK YET: it is tested against a
// pretend robot (tests/flash.test.ts). Every step checks before it changes,
// and a failed install puts back what it touched.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

export interface RunOptions {
  /** Run as root, through sudo with the account's password. */
  sudo?: boolean;
  /** Bytes for the command's standard input. */
  input?: Buffer | Readable;
  /** Where to send the command's standard output instead of keeping it. */
  output?: Writable;
  timeoutMs?: number;
}

export interface RunResult {
  code: number;
  out: string;
  err: string;
}

/** A shell on the duck. */
export interface RobotShell {
  run(command: string, options?: RunOptions): Promise<RunResult>;
  /** The fingerprint of the key the duck identified itself with. */
  readonly fingerprint: string;
  close(): void;
}

export interface FlashTarget {
  host: string;
  port?: number;
  user?: string;
  password?: string;
}

export type StepStatus = "todo" | "doing" | "ok" | "warn" | "failed" | "skipped";

export interface FlashStep {
  id: string;
  title: string;
  status: StepStatus;
  /** What was found or done, in a sentence. */
  detail: string;
}

export interface Bundle {
  ready: boolean;
  version: string | null;
  bytes: number;
  sha256: string | null;
  builtAt: string | null;
}

export interface FlashState {
  job: "check" | "install" | "remove" | null;
  running: boolean;
  host: string;
  steps: FlashStep[];
  /** How the last job ended. */
  result: { ok: boolean; text: string; url?: string; code?: string } | null;
  /** What the duck said about itself in the last check. */
  found: { build: string | null; installed: string | null; fingerprint: string | null; keeps: boolean } | null;
  bundle: Bundle;
}

export interface InstallOptions {
  /** Also start the app when the duck restarts. Needs the system partition made writable for a moment. */
  keep?: boolean;
  /** Stop the duck fetching system updates by itself (an update removes the start-up entry). */
  pauseUpdates?: boolean;
  /** The code a phone types to use the duck's copy of the app. */
  accessCode: string;
  /** Go on even though the duck's identity key is not the one seen last time. */
  acceptNewKey?: boolean;
}

/** Stops a job with a sentence for the person. */
export class FlashError extends Error {}

export const APP_DIR = "/var/lib/robot/micro-penguin-duck";
export const UNIT = "micro-penguin-duck.service";
export const APP_PORT = 4747;
const SOCKET = "/run/robotd.sock";
/** Room the install needs on the duck: the archive, the unpacked copy, and the previous copy kept for going back. */
const HEADROOM = 3.2;

export const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** The service file. Deliberately modest: the duck's own control loop always comes first. */
export function unitFile(): string {
  return `[Unit]
Description=micro-penguin-duck: the web app that runs on the duck
After=network-online.target robotd.service
Wants=network-online.target

[Service]
Type=simple
User=microduck
SupplementaryGroups=robot
WorkingDirectory=${APP_DIR}
ExecStart=${APP_DIR}/release/micro-penguin-duck --onboard --root ${APP_DIR}/release --data ${APP_DIR}/data --port ${APP_PORT} --robotd ${SOCKET}
Restart=on-failure
RestartSec=3
# The walking loop must never wait for a web page.
Nice=10
CPUWeight=20
MemoryMax=256M
NoNewPrivileges=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
`;
}

/** What "Install" will do, in the order it does it, for the person to read first. */
export function plan(options: Pick<InstallOptions, "keep" | "pauseUpdates">): string[] {
  return [
    "Check the duck again, exactly as above.",
    "Save a copy of the duck's settings folder on this computer (it holds its Wi-Fi password, so it stays private here).",
    ...(options.pauseUpdates ? ["Tell the duck not to fetch system updates by itself."] : []),
    `Copy the app into ${APP_DIR} — the only folder it ever writes to.`,
    "Start it as a small background service, with less priority than the duck's own walking software.",
    "Check that the app answers and that the duck still reports itself healthy. If not: stop the service and take the files off again.",
    options.keep
      ? "Make it start with the duck: open the system partition for writing for a moment, add one start-up entry, and lock it again."
      : "Leave the system partition alone. Restarting the duck stops the app; press Install again to bring it back.",
  ];
}

// ---- SSH ---------------------------------------------------------------------------

/** Open a shell on the duck over SSH. Rejects with a FlashError that says what to do. */
export async function connectSsh(target: FlashTarget): Promise<RobotShell> {
  const ssh2 = await import("ssh2");
  const { Client } = ssh2.default ?? ssh2;
  const password = target.password ?? "microduck";
  const client = new Client();
  let fingerprint = "";
  await new Promise<void>((resolve, reject) => {
    client.once("ready", resolve);
    client.once("error", (error: Error & { level?: string; code?: string }) => {
      const where = `${target.host}${target.port && target.port !== 22 ? `:${target.port}` : ""}`;
      if (error.level === "client-authentication") reject(new FlashError("The duck did not accept the login. The stock account is microduck with the password microduck — if you changed it, open “Login details” and type yours."));
      else if (error.code === "ECONNREFUSED") reject(new FlashError(`The duck at ${where} is there, but its remote login is closed. Hold the RESET pinhole on its face for five seconds with a pin — it honks and the light blinks blue — then try again within 30 minutes.`));
      else if (error.code === "ENOTFOUND" || error.code === "EHOSTUNREACH" || error.code === "ETIMEDOUT" || error.level === "client-timeout") reject(new FlashError(`Nothing answered at ${where}. Check the address, and that the duck and this computer are on the same Wi-Fi.`));
      else reject(new FlashError(`Could not log in to the duck at ${where}: ${error.message}.`));
    });
    client.connect({
      host: target.host,
      port: target.port ?? 22,
      username: target.user ?? "microduck",
      password,
      // Password only: nothing from this computer's own SSH setup is read or offered.
      agent: undefined,
      tryKeyboard: false,
      readyTimeout: 12_000,
      keepaliveInterval: 5000,
      hostVerifier: (key: Buffer) => {
        fingerprint = `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
        return true; // Compared with the one remembered before anything is changed (see Flasher).
      },
    });
  });

  const run = (command: string, options: RunOptions = {}): Promise<RunResult> =>
    new Promise((resolve, reject) => {
      const line = options.sudo ? `sudo -S -p '' sh -c ${quote(command)}` : command;
      client.exec(line, (error, stream) => {
        if (error) return reject(new FlashError(`The duck would not run a command: ${error.message}.`));
        const out: Buffer[] = [], err: Buffer[] = [];
        let size = 0;
        const timer = setTimeout(() => {
          stream.close();
          reject(new FlashError("The duck stopped answering in the middle of a step."));
        }, options.timeoutMs ?? 30_000);
        const keep = (into: Buffer[]) => (chunk: Buffer): void => {
          if ((size += chunk.length) < 2_000_000) into.push(chunk);
        };
        if (options.output) stream.pipe(options.output, { end: false });
        else stream.on("data", keep(out));
        stream.stderr.on("data", keep(err));
        stream.on("close", (code: number | null) => {
          clearTimeout(timer);
          resolve({ code: code ?? 255, out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8") });
        });
        if (options.sudo) stream.write(`${password}\n`);
        const input = options.input;
        if (!input) stream.end();
        else if (Buffer.isBuffer(input)) stream.end(input);
        else input.pipe(stream);
      });
    });

  return {
    run,
    get fingerprint() {
      return fingerprint;
    },
    close: () => client.end(),
  };
}

// ---- the jobs ---------------------------------------------------------------------

export interface FlasherOptions {
  /** Where onboard/dist is (the built copy for the duck). */
  bundleDir: string;
  /** Where backups go. */
  backupDir: string;
  /** Identity keys of ducks seen before, by address. */
  knownKeys: Record<string, string>;
  /** Called when a duck's key should be remembered. */
  remember(host: string, fingerprint: string): void;
  connect?: (target: FlashTarget) => Promise<RobotShell>;
  /** Asks the app on the duck whether it is up. Default: an HTTP request to its /api/hello. */
  probe?: (url: string) => Promise<boolean>;
}

async function probeHttp(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/api/hello`, { signal: AbortSignal.timeout(2500) });
    return response.ok && ((await response.json()) as { app?: string }).app === "micro-penguin-duck";
  } catch {
    return false;
  }
}

const first = (text: string): string => text.trim().split("\n")[0] ?? "";

export class Flasher extends EventEmitter<{ change: [state: FlashState] }> {
  readonly #options: FlasherOptions;
  #state: FlashState;

  constructor(options: FlasherOptions) {
    super();
    this.#options = options;
    this.#state = { job: null, running: false, host: "", steps: [], result: null, found: null, bundle: this.bundle() };
  }

  /** The copy of the app built for the duck, if it has been built. */
  bundle(): Bundle {
    try {
      const info = JSON.parse(fs.readFileSync(path.join(this.#options.bundleDir, "bundle.json"), "utf8")) as { version: string; file: string; bytes: number; sha256: string; builtAt: string };
      const file = path.join(this.#options.bundleDir, info.file);
      if (fs.statSync(file).size !== info.bytes) throw new Error("size");
      return { ready: true, version: info.version, bytes: info.bytes, sha256: info.sha256, builtAt: info.builtAt };
    } catch {
      return { ready: false, version: null, bytes: 0, sha256: null, builtAt: null };
    }
  }

  state(): FlashState {
    return { ...this.#state, bundle: this.bundle() };
  }

  #emit(): void {
    this.emit("change", this.state());
  }

  #begin(job: FlashState["job"], host: string, steps: [id: string, title: string][]): void {
    if (this.#state.running) throw new FlashError("The duck is already being worked on. Wait for that to finish.");
    this.#state = { ...this.#state, job, running: true, host, result: null, steps: steps.map(([id, title]) => ({ id, title, status: "todo", detail: "" })) };
    this.#emit();
  }

  /** Run one step: its function returns the sentence to show, or throws a FlashError to stop the job. */
  async #step(id: string, work: () => Promise<string | { warn: string } | { skip: string }>): Promise<void> {
    const step = this.#state.steps.find((s) => s.id === id);
    if (!step) throw new Error(`no step ${id}`);
    step.status = "doing";
    this.#emit();
    try {
      const said = await work();
      if (typeof said === "string") [step.status, step.detail] = ["ok", said];
      else if ("warn" in said) [step.status, step.detail] = ["warn", said.warn];
      else [step.status, step.detail] = ["skipped", said.skip];
    } catch (error) {
      step.status = "failed";
      step.detail = error instanceof FlashError ? error.message : `Something unexpected went wrong: ${(error as Error).message}`;
      throw error instanceof FlashError ? error : new FlashError(step.detail);
    } finally {
      this.#emit();
    }
  }

  #finish(result: FlashState["result"]): FlashState {
    for (const step of this.#state.steps) if (step.status === "todo" || step.status === "doing") step.status = "skipped";
    this.#state = { ...this.#state, running: false, result };
    this.#emit();
    return this.state();
  }

  static readonly CHECKS: [string, string][] = [
    ["login", "Log in to the duck"],
    ["board", "It is a Microduck"],
    ["system", "Its system version"],
    ["health", "The duck's own software is healthy"],
    ["socket", "Its control service is there"],
    ["sudo", "Administrator access works"],
    ["space", "There is room for the app"],
    ["exec", "Programs may run from its data folder"],
    ["port", "The app's port is free"],
    ["installed", "Is the app already on it?"],
  ];

  /**
   * Look at the duck without changing anything on it. Returns the shell, still
   * open, when everything needed for an install is in place.
   */
  async #inspect(target: FlashTarget, acceptNewKey: boolean): Promise<RobotShell> {
    const connect = this.#options.connect ?? connectSsh;
    let shell: RobotShell | null = null;
    const found = { build: null as string | null, installed: null as string | null, fingerprint: null as string | null, keeps: false };
    this.#state.found = found;
    try {
      await this.#step("login", async () => {
        shell = await connect(target);
        found.fingerprint = shell.fingerprint;
        const known = this.#options.knownKeys[target.host];
        if (known && shell.fingerprint && known !== shell.fingerprint && !acceptNewKey) {
          throw new FlashError("This duck's identity key is not the one seen last time at this address. That is normal after a system update or a factory reset. If neither happened, stop here; otherwise tick “It was reset or updated” and try again.");
        }
        const who = await shell.run("id -un");
        if (who.code !== 0) throw new FlashError("Logged in, but the duck would not run a command.");
        return `Logged in as ${first(who.out)}.`;
      });
      const sh = shell as unknown as RobotShell;

      await this.#step("board", async () => {
        const board = first((await sh.run("tr '\\0' '\\n' < /proc/device-tree/compatible 2>/dev/null | head -n 1")).out);
        const arch = first((await sh.run("uname -m")).out);
        if (!board.startsWith("pollen,microduck")) throw new FlashError(`This does not look like a Microduck: its board says “${board || "nothing"}”. Nothing was changed.`);
        if (arch !== "aarch64") throw new FlashError(`The app is built for 64-bit ARM, and this computer says ${arch || "nothing"}. Nothing was changed.`);
        return `${board}, ${arch}.`;
      });

      await this.#step("system", async () => {
        const release = await sh.run(". /etc/os-release 2>/dev/null; echo \"${PRETTY_NAME:-unknown system}|${BUILD_ID:-${VERSION_ID:-}}\"");
        const [name, build] = first(release.out).split("|");
        found.build = build || null;
        const daemon = first((await sh.run("robotctl version 2>/dev/null")).out);
        return `${name}${build ? `, build ${build}` : ""}${daemon ? ` — ${daemon}` : ""}.`;
      });

      await this.#step("health", async () => {
        const health = await sh.run("robotctl health 2>&1", { timeoutMs: 20_000 });
        if (health.code === 127) throw new FlashError("The duck's own tools (robotctl) are missing. This installer only adds to the stock system. Nothing was changed.");
        if (health.code !== 0) throw new FlashError(`The duck says it is not healthy: ${first(health.out) || "no reason given"}. Sort that out first — the app would only add to the confusion. Nothing was changed.`);
        return first(health.out) || "Healthy.";
      });

      await this.#step("socket", async () => {
        const stat = first((await sh.run(`stat -c '%G %a' ${SOCKET} 2>/dev/null`)).out);
        if (!stat) throw new FlashError(`The duck's control service is not running (no ${SOCKET}). Nothing was changed.`);
        const groups = (await sh.run("id -Gn")).out.split(/\s+/);
        const [group] = stat.split(" ");
        if (!groups.includes(group)) return { warn: `The control socket belongs to the group ${group}, which the login is not in. The app may not be allowed to drive.` };
        return `Present, open to the group ${group}.`;
      });

      await this.#step("sudo", async () => {
        const root = await sh.run("id -u", { sudo: true });
        if (root.code !== 0 || first(root.out) !== "0") throw new FlashError("The login works but administrator access (sudo) does not, so nothing can be installed. Nothing was changed.");
        return "Yes.";
      });

      await this.#step("space", async () => {
        const free = Number(first((await sh.run("df -Pk /var/lib/robot | tail -n 1 | awk '{print $4}'")).out)) * 1024;
        const need = Math.ceil(this.bundle().bytes * HEADROOM);
        if (!Number.isFinite(free)) return { warn: "Could not read how much room is left." };
        if (free < need) throw new FlashError(`The duck has ${(free / 1e6).toFixed(0)} MB free and the app needs about ${(need / 1e6).toFixed(0)} MB. Nothing was changed.`);
        return `${(free / 1e6).toFixed(0)} MB free; the app needs about ${(need / 1e6).toFixed(0)} MB.`;
      });

      await this.#step("exec", async () => {
        const options = first((await sh.run("findmnt -no OPTIONS -T /var/lib/robot 2>/dev/null || awk '$2 == \"/var/lib/robot\" || $2 == \"/var\" || $2 == \"/data\" {print $4}' /proc/mounts | tail -n 1")).out);
        if (/(^|,)noexec(,|$)/.test(options)) throw new FlashError("The duck's data folder does not allow programs to run from it, and that is the only place the app may live. Nothing was changed.");
        return options ? "Yes." : { warn: "Could not tell; the install will find out." };
      });

      await this.#step("port", async () => {
        const mine = first((await sh.run(`systemctl is-active ${UNIT} 2>/dev/null`)).out) === "active";
        const busy = (await sh.run(`(ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -q ':${APP_PORT} '`)).code === 0;
        if (busy && !mine) throw new FlashError(`Something else on the duck already uses port ${APP_PORT}. Nothing was changed.`);
        return mine ? "In use by this app, which is running." : "Free.";
      });

      await this.#step("installed", async () => {
        found.installed = first((await sh.run(`cat ${APP_DIR}/release/VERSION 2>/dev/null`)).out) || null;
        found.keeps = (await sh.run(`test -e /etc/systemd/system/${UNIT}`)).code === 0;
        if (!found.installed) return "Not yet.";
        return `Version ${found.installed} is on it${found.keeps ? ", set to start with the duck" : ""}. Installing replaces it and keeps your moves.`;
      });

      return sh;
    } catch (error) {
      (shell as RobotShell | null)?.close();
      throw error;
    }
  }

  /** Look, change nothing. */
  async check(target: FlashTarget, acceptNewKey = false): Promise<FlashState> {
    this.#begin("check", target.host, Flasher.CHECKS);
    try {
      const shell = await this.#inspect(target, acceptNewKey);
      shell.close();
      const warned = this.#state.steps.some((s) => s.status === "warn");
      return this.#finish({ ok: true, text: warned ? "The duck can take the app, with the cautions above. Nothing was changed." : "The duck is ready for the app. Nothing was changed." });
    } catch (error) {
      return this.#finish({ ok: false, text: (error as Error).message });
    }
  }

  /** Put the app on the duck and start it. */
  async install(target: FlashTarget, options: InstallOptions): Promise<FlashState> {
    const bundle = this.bundle();
    if (!bundle.ready) throw new FlashError("The duck's copy of the app has not been built yet. Press “Build it” first.");
    this.#begin("install", target.host, [
      ...Flasher.CHECKS,
      ["backup", "Save a copy of the duck's settings on this computer"],
      ["updates", "Pause automatic system updates"],
      ["copy", "Copy the app to the duck"],
      ["unpack", "Unpack it"],
      ["start", "Start it"],
      ["answer", "The app answers"],
      ["after", "The duck is still healthy"],
      ["keep", "Start with the duck"],
    ]);
    let shell: RobotShell | null = null;
    let touched = false;
    let hadRelease = false;
    try {
      shell = await this.#inspect(target, options.acceptNewKey === true);
      const sh = shell;
      const must = async (command: string, what: string, run: RunOptions = {}): Promise<RunResult> => {
        const result = await sh.run(command, run);
        if (result.code !== 0) throw new FlashError(`${what} (${first(result.err) || first(result.out) || `exit ${result.code}`}).`);
        return result;
      };
      if (sh.fingerprint) this.#options.remember(target.host, sh.fingerprint);
      // Known before anything is touched: a failed install must never take a working copy away.
      hadRelease = (await sh.run(`test -d ${APP_DIR}/release`)).code === 0;

      await this.#step("backup", async () => {
        fs.mkdirSync(this.#options.backupDir, { recursive: true, mode: 0o700 });
        const file = path.join(this.#options.backupDir, `duck-settings-${target.host.replace(/[^A-Za-z0-9.-]/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}.tar.gz`);
        const out = fs.createWriteStream(file, { mode: 0o600 });
        const done = new Promise<void>((resolve, reject) => out.once("finish", resolve).once("error", reject));
        // Everything but this app's own folder and the big policy files, which come back with the stock software.
        const saved = await sh.run("tar -czf - -C /var/lib --exclude=robot/micro-penguin-duck --exclude='*.onnx' robot 2>/dev/null", { sudo: true, output: out, timeoutMs: 120_000 });
        out.end();
        await done;
        const bytes = fs.statSync(file).size;
        if (saved.code > 1 || bytes < 64) {
          fs.rmSync(file, { force: true });
          return { warn: "Could not copy the duck's settings folder. The install does not touch it, so going on is safe." };
        }
        return `Saved ${(bytes / 1024).toFixed(0)} KB to ${file}. It holds the duck's Wi-Fi password: keep it to yourself.`;
      });

      await this.#step("updates", async () => {
        if (!options.pauseUpdates) return { skip: "Left as they are." };
        const off = await sh.run("microduck-osupdate auto off", { sudo: true, timeoutMs: 20_000 });
        if (off.code !== 0) return { warn: `The duck would not pause its updates (${first(off.err) || first(off.out) || "no reason given"}). After a system update, press Install again.` };
        return "Paused. Turn them back on with: sudo microduck-osupdate auto on";
      });

      await this.#step("copy", async () => {
        const file = path.join(this.#options.bundleDir, "micro-penguin-duck-linux-arm64.tar.gz");
        await must(`install -d -o "$SUDO_USER" -m 0755 ${APP_DIR} ${APP_DIR}/data`, "Could not make the app's folder on the duck", { sudo: true });
        touched = true;
        await must(`cat > ${APP_DIR}/bundle.part`, "The copy was cut short", { input: fs.createReadStream(file), timeoutMs: 15 * 60_000 });
        const sum = first((await must(`sha256sum ${APP_DIR}/bundle.part`, "Could not check the copy")).out).split(/\s+/)[0];
        if (sum !== bundle.sha256) throw new FlashError("The copy on the duck does not match the one sent. Try again; a weak Wi-Fi signal is the usual reason.");
        return `${(bundle.bytes / 1e6).toFixed(1)} MB sent and checked.`;
      });

      await this.#step("unpack", async () => {
        await must(`cd ${APP_DIR} && rm -rf release.new && mkdir release.new && tar -xzf bundle.part -C release.new && chmod 0755 release.new/micro-penguin-duck && test -x release.new/micro-penguin-duck`, "Could not unpack the app on the duck");
        // The code for other devices is the one this computer shows; moves already on the duck stay.
        const secrets = `${APP_DIR}/data/secrets.json`;
        if ((await sh.run(`test -s ${secrets}`)).code !== 0) {
          await must(`umask 077 && cat > ${secrets}`, "Could not write the app's settings", { input: Buffer.from(`${JSON.stringify({ accessCode: options.accessCode, claudeKey: "", setupCodes: {} }, null, 2)}\n`) });
        }
        await must(`cd ${APP_DIR} && rm -rf release.old && { [ ! -d release ] || mv release release.old; } && mv release.new release && rm -f bundle.part`, "Could not put the new copy in place");
        return hadRelease ? "Unpacked. The previous copy is kept beside it until this one has proved itself." : "Unpacked.";
      });

      await this.#step("start", async () => {
        await must(`umask 022 && printf '%s' ${quote(unitFile())} > /run/systemd/system/${UNIT} && systemctl daemon-reload && systemctl restart ${UNIT}`, "The duck would not start the app", { sudo: true, timeoutMs: 40_000 });
        return "Started as a background service. It lasts until the duck restarts.";
      });

      const url = `http://${target.host}:${APP_PORT}`;
      await this.#step("answer", async () => {
        const probe = this.#options.probe ?? probeHttp;
        for (let i = 0; i < 20; i++) {
          if (first((await sh.run(`systemctl is-active ${UNIT}`)).out) === "failed") break;
          if (await probe(url)) return `It answers at ${url}.`;
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        const log = (await sh.run(`journalctl -u ${UNIT} -n 6 --no-pager -o cat 2>/dev/null`, { sudo: true })).out.trim().split("\n").slice(-3).join(" / ");
        throw new FlashError(`The app was started but does not answer at ${url}.${log ? ` Its last words: ${log}` : ""}`);
      });

      await this.#step("after", async () => {
        const health = await sh.run("robotctl health 2>&1", { timeoutMs: 20_000 });
        if (health.code !== 0) throw new FlashError(`After starting the app the duck says it is not healthy: ${first(health.out) || "no reason given"}.`);
        return first(health.out) || "Healthy.";
      });

      await this.#step("keep", async () => {
        if (!options.keep) {
          // An older start-up entry would bring back whatever copy is there: say so rather than leave a surprise.
          return this.#state.found?.keeps ? { warn: "An earlier install set the app to start with the duck, and that entry is still there." } : { skip: "Not asked for. Restarting the duck stops the app; Install brings it back." };
        }
        // The system partition is read-only. Open it for the shortest time that will do, and always close it again.
        const kept = await sh.run(`mount -o remount,rw / && { cp /run/systemd/system/${UNIT} /etc/systemd/system/${UNIT} && systemctl enable ${UNIT} >/dev/null 2>&1; status=$?; sync; mount -o remount,ro /; exit $status; }`, { sudo: true, timeoutMs: 40_000 });
        if (kept.code !== 0) return { warn: `The app runs now, but could not be set to start with the duck (${first(kept.err) || `exit ${kept.code}`}). After a restart, press Install again.` };
        return "It will start with the duck. A system update removes this entry; Install puts it back.";
      });

      await sh.run(`rm -rf ${APP_DIR}/release.old`);
      sh.close();
      return this.#finish({ ok: true, text: `The app is on the duck. Open ${url} on any device on the same Wi-Fi.`, url, code: options.accessCode });
    } catch (error) {
      // Put back what this install touched. The stock software was never changed, so there is nothing else to undo.
      if (shell && touched) {
        const back = hadRelease
          ? `systemctl stop ${UNIT} 2>/dev/null; cd ${APP_DIR} && [ -d release.old ] && rm -rf release && mv release.old release; rm -f ${APP_DIR}/bundle.part; rm -rf ${APP_DIR}/release.new; systemctl restart ${UNIT} 2>/dev/null; true`
          : `systemctl stop ${UNIT} 2>/dev/null; rm -f /run/systemd/system/${UNIT}; systemctl daemon-reload; rm -rf ${APP_DIR}/release ${APP_DIR}/release.new ${APP_DIR}/bundle.part; true`;
        await shell.run(back, { sudo: true, timeoutMs: 40_000 }).catch(() => undefined);
      }
      shell?.close();
      const undone = touched ? (hadRelease ? " The previous copy of the app was put back." : " What had been copied was taken off again.") : "";
      return this.#finish({ ok: false, text: `${(error as Error).message}${undone}` });
    }
  }

  /** Take the app off the duck. `keepMoves` leaves its data folder (your moves on the duck). */
  async remove(target: FlashTarget, keepMoves = false, acceptNewKey = false): Promise<FlashState> {
    this.#begin("remove", target.host, [
      ["login", "Log in to the duck"],
      ["brains", "Give the duck back its own networks"],
      ["stop", "Stop the app"],
      ["entry", "Remove its start-up entry"],
      ["files", "Remove its files"],
      ["after", "The duck is healthy"],
    ]);
    let shell: RobotShell | null = null;
    try {
      await this.#step("login", async () => {
        shell = await (this.#options.connect ?? connectSsh)(target);
        const known = this.#options.knownKeys[target.host];
        if (known && shell.fingerprint && known !== shell.fingerprint && !acceptNewKey) throw new FlashError("This duck's identity key is not the one seen last time at this address. Tick “It was reset or updated” if that is why, and try again.");
        if ((await shell.run("id -u", { sudo: true })).out.trim() !== "0") throw new FlashError("Administrator access (sudo) does not work with that login.");
        return "Logged in.";
      });
      const sh = shell as unknown as RobotShell;
      await this.#step("brains", async () => {
        // Networks sent from the app live in its folder and the duck's settings point at them:
        // the slots go back to the duck's own before the files go away.
        const program = `${APP_DIR}/release/micro-penguin-duck`;
        if ((await sh.run(`test -x ${program}`)).code !== 0) return { skip: "The app's program is not there, so there was nothing to ask with." };
        const ask = `${program} --onboard --root ${APP_DIR}/release --data ${APP_DIR}/data --robotd ${SOCKET} --release-brains`;
        // As the login itself when it may use the control socket; otherwise as that login with the socket's group.
        let said = await sh.run(`${ask} 2>&1`, { timeoutMs: 90_000 });
        if (said.code === 2) said = await sh.run(`sudo -u "$SUDO_USER" -g "$(stat -c %G ${SOCKET})" ${ask} 2>&1`, { sudo: true, timeoutMs: 90_000 });
        const last = said.out.trim().split("\n").at(-1) ?? "";
        if (said.code === 0) return last || "Done.";
        return { warn: `Could not make sure (${last || `exit ${said.code}`}). The duck falls back to its own network when a file is missing; to be certain, run: sudo robotctl policy reset` };
      });
      await this.#step("stop", async () => {
        await sh.run(`systemctl stop ${UNIT} 2>/dev/null; rm -f /run/systemd/system/${UNIT}; systemctl daemon-reload`, { sudo: true, timeoutMs: 40_000 });
        return "Stopped.";
      });
      await this.#step("entry", async () => {
        if ((await sh.run(`test -e /etc/systemd/system/${UNIT} || test -L /etc/systemd/system/multi-user.target.wants/${UNIT}`)).code !== 0) return { skip: "There was none." };
        const gone = await sh.run(`mount -o remount,rw / && { systemctl disable ${UNIT} >/dev/null 2>&1; rm -f /etc/systemd/system/${UNIT} /etc/systemd/system/multi-user.target.wants/${UNIT}; status=$?; sync; mount -o remount,ro /; systemctl daemon-reload; exit $status; }`, { sudo: true, timeoutMs: 40_000 });
        if (gone.code !== 0) throw new FlashError(`Could not remove the start-up entry (${first(gone.err) || `exit ${gone.code}`}). The app is stopped; the entry would start it again after a restart.`);
        return "Removed.";
      });
      await this.#step("files", async () => {
        const what = keepMoves ? `${APP_DIR}/release ${APP_DIR}/release.old ${APP_DIR}/release.new ${APP_DIR}/bundle.part` : APP_DIR;
        const gone = await sh.run(`rm -rf ${what}`, { sudo: true });
        if (gone.code !== 0) throw new FlashError(`Could not remove the app's files (${first(gone.err)}).`);
        return keepMoves ? "The program is gone; your moves on the duck were kept." : "Gone.";
      });
      await this.#step("after", async () => {
        const health = await sh.run("robotctl health 2>&1", { timeoutMs: 20_000 });
        return health.code === 0 ? first(health.out) || "Healthy." : { warn: `The duck says: ${first(health.out) || "not healthy"}. The app is gone, so that is not from it.` };
      });
      sh.close();
      return this.#finish({ ok: true, text: "The app is off the duck. Its own software was never changed." });
    } catch (error) {
      (shell as RobotShell | null)?.close();
      return this.#finish({ ok: false, text: (error as Error).message });
    }
  }
}
