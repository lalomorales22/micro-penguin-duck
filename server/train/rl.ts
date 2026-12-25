// Reinforcement learning with the user's clone of Pollen's microduck_rl.
//
// The app trains nothing itself. It runs the clone's own commands (`uv sync`,
// `uv run train …`, `scripts/export.py`) one job at a time, follows what they
// print and remembers what happened.
//
// Everything a job writes stays in the app's data folder:
//
//   <dataDir>/rl-venv/          the Python environment (uv's UV_PROJECT_ENVIRONMENT)
//   <dataDir>/rl/logs/rsl_rl/   training runs: <experiment>/<date>_<name>/model_<N>.pt
//   <dataDir>/rl/exports/       .onnx files exported from checkpoints
//   <dataDir>/rl/warp-cache/    the physics kernels Warp compiles on a first run
//   <dataDir>/rl/pycache/       Python's bytecode
//   <dataDir>/rl/jobs.json      the job list, so finished jobs survive a restart
//
// (uv itself keeps what it downloads in its own cache, as it does for every project.)
//
// The clone is only read: jobs run from <dataDir>/rl with `uv --project <clone>`,
// the lockfile is never rewritten (--frozen) and Python keeps its bytecode out
// of the source tree. Nothing is uploaded either: runs log to local files,
// Weights & Biases is switched off and the trainer's cloud switch (--hf-jobs)
// is disarmed for every job. cloudCommand() only writes the command out for
// the user to run themselves. What is downloaded: the packages at install,
// and Pollen's teacher checkpoints, which the VelStand tasks fetch from the
// Hugging Face Hub when they start.
//
// Checked on an Apple M1 with 8 GB (macOS, no CUDA): the install took 20 s and
// 1.2 GB; a smoke test (64 robots, 5 iterations, on the processor) 100 s the
// first time, of which 45 s starting Python and 30 s compiling kernels, then
// about 5 s an iteration; an export 18 s.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeTask, familyOf, parseTaskIds } from "./tasks.ts";

export interface RlTask {
  id: string;
  label: string;
  about: string;
  mode: "walk" | "roller";
  /** The official file it corresponds to. */
  produces: string | null;
}

export interface RlSetup {
  /** The path looked at. */
  repo: string;
  repoFound: boolean;
  /** uv was found. */
  uv: boolean;
  /** The environment is installed and its packages can be found. */
  ready: boolean;
  canTrainHere: "yes" | "smoke-only" | "no";
  why: string;
  tasks: RlTask[];
  /** Sentences, each something the user can act on. */
  problems: string[];
}

export interface RlJob {
  id: string;
  kind: "install" | "smoke" | "train" | "export";
  task: string | null;
  state: "running" | "done" | "failed" | "stopped";
  /** The exact command line, ready to paste into a terminal. */
  command: string;
  startedAt: string;
  endedAt: string | null;
  /** The iteration the trainer last announced (it counts from 0), and the one it stops at. */
  iteration: number | null;
  iterations: number | null;
  /** The latest mean reward the trainer printed. */
  reward: number | null;
  /** The learning curve, thinned to at most HISTORY_POINTS points. */
  history: { iteration: number; reward: number }[];
  /** The last LOG_LINES lines of output. */
  log: string[];
  /** Install: the environment's folder. Smoke and train: the run's folder. Export: the .onnx file. */
  result: string | null;
  /** A sentence, when it failed. */
  error: string | null;
}

export interface RlRun {
  path: string;
  task: string | null;
  when: string;
  /** Checkpoint files, oldest first; the last is the one a run exports by default. */
  checkpoints: string[];
}

export class RlError extends Error {}

export const LOG_LINES = 300;
export const HISTORY_POINTS = 500;
/** The smoke test AGENTS.md prescribes before any long run. */
export const SMOKE = { envs: 64, iterations: 5 } as const;
/** How many robots a real run simulates at once (the README's number). */
const FULL_ENVS = 4096;
const JOBS_KEPT = 20;
const TASKS_FILE = "src/mjlab_microduck/tasks/__init__.py";
/** Dropped into a run's folder so a later export knows the exact task it was trained for. */
const RUN_NOTE = "micro-penguin-duck.json";

const WHAT: Record<RlJob["kind"], string> = {
  install: "The installation",
  smoke: "A smoke test",
  train: "A training run",
  export: "An export",
};

/** Colour and cursor codes a terminal would swallow. */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * What one line of the trainer's output says about progress. rsl_rl prints a
 * block per iteration: a `Learning iteration 12/5000` header, then statistics
 * among which `Mean reward: -3.21` once an episode has ended.
 */
export function parseTrainerLine(line: string): { iteration: number; iterations: number } | { reward: number } | null {
  const header = /Learning iteration (\d+)\/(\d+)/.exec(line);
  if (header) return { iteration: Number(header[1]), iterations: Number(header[2]) };
  const reward = /^\s*Mean reward:\s*(-?\d+(?:\.\d+)?(?:e[-+]?\d+)?)\s*$/i.exec(line);
  if (reward) return { reward: Number(reward[1]) };
  return null;
}

/** A word as a shell would need it written. */
function quote(word: string): string {
  return /^[A-Za-z0-9_/.:=@%+,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Where programs are looked for: PATH, then the places a Mac app started from the Finder does not have on it. */
function searchDirs(): string[] {
  const home = os.homedir();
  return [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    "/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local/bin"), path.join(home, ".cargo/bin"),
  ];
}

function findProgram(name: string): string | null {
  for (const dir of searchDirs()) {
    if (isExecutable(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

/**
 * Whether full training can run on this computer, and why. The trainer
 * simulates on MuJoCo Warp, which is only fast on CUDA. Without it the same
 * code runs on the processor: measured on an Apple M1 (8 GB) with the smoke
 * test's 64 robots, about 320 simulated steps a second, where one iteration of
 * a real run is 4096 robots x 24 steps and a run is 1000 to 4000 iterations.
 */
export function capability(): Pick<RlSetup, "canTrainHere" | "why"> {
  if (process.platform === "darwin" && process.arch !== "arm64") {
    return { canTrainHere: "no", why: "The trainer's libraries (PyTorch 2.9 and Warp 1.12) are not made for Intel Macs, so the training environment cannot be installed on this computer." };
  }
  if (findProgram("nvidia-smi")) {
    return { canTrainHere: "yes", why: "This computer has an NVIDIA graphics card, which is what the trainer runs on." };
  }
  const where = process.platform === "darwin" ? "A Mac has no NVIDIA graphics card" : "No NVIDIA graphics card was found on this computer";
  return {
    canTrainHere: "smoke-only",
    why: `${where}, and the trainer's physics (MuJoCo Warp) is only fast on one. On the processor it works, slowly: an Apple M1 simulates about 300 robot steps a second, and a real run needs 100 to 400 million of them, which is days to weeks. So this computer is for smoke tests. Train for real with the Hugging Face Jobs command, or on a PC with an NVIDIA card.`,
  };
}

/** The iteration a checkpoint file was saved at (`model_<N>.pt`), or -1 for any other file. */
const iterationOf = (file: string): number => Number(/(?:^|\/)model_(\d+)\.pt$/.exec(file)?.[1] ?? -1);

/** A job as it runs. */
interface Running {
  job: RlJob;
  child: ChildProcess;
  /** Stop was asked for. */
  stopping: boolean;
  /** Reward samples seen, and how many of them one point of the curve stands for. */
  samples: number;
  stride: number;
  /** A log-only change is waiting for its turn to be announced. */
  announce: NodeJS.Timeout | null;
  /** The harder kill that follows a stop nobody obeyed. */
  kill: NodeJS.Timeout | null;
  /** What the job produced, asked once it has ended well; throws RlError when it produced nothing. */
  result: () => string;
}

/**
 * Where Pollen's trainer is: where you say (or MICRODUCK_RL says), else a clone
 * beside this folder, else the copy the installer fetched for the robot model.
 */
function findRepo(given?: string): string {
  const said = given ?? process.env.MICRODUCK_RL;
  if (said) return path.resolve(said);
  const project = path.resolve(import.meta.dirname, "../..");
  const beside = path.resolve(project, "../microduck_rl");
  return [beside, path.join(project, ".cache/microduck_rl")].find((dir) => fs.existsSync(path.join(dir, "pyproject.toml"))) ?? beside;
}

export class Rl extends EventEmitter<{ job: [RlJob] }> {
  readonly #repo: string;
  readonly #home: string;
  readonly #venv: string;
  readonly #uvGiven: string | undefined;
  /** Newest first. */
  #jobs: RlJob[] = [];
  #running: Running | null = null;

  constructor(options: { dataDir: string; repo?: string; /** The uv program, when it is not where programs are usually found. */ uv?: string }) {
    super();
    this.#repo = findRepo(options.repo);
    this.#home = path.resolve(options.dataDir, "rl");
    this.#venv = path.resolve(options.dataDir, "rl-venv");
    this.#uvGiven = options.uv;
    this.#restore();
  }

  // ── What is there ─────────────────────────────────────────────────────────

  async setup(): Promise<RlSetup> {
    const repoFound = fs.existsSync(path.join(this.#repo, TASKS_FILE)) && fs.existsSync(path.join(this.#repo, "pyproject.toml"));
    const uv = this.#uv() !== null;
    const ready = repoFound && uv && this.#installed() && await this.#packagesFound();
    const problems: string[] = [];
    if (!repoFound) {
      problems.push(`The microduck_rl folder was not found at ${this.#repo}. Clone https://github.com/pollen-robotics/microduck_rl there, or start the app with MICRODUCK_RL set to where your copy is.`);
    }
    if (!uv) problems.push("uv, the tool that installs the trainer, is not on this computer. Install it from https://docs.astral.sh/uv/ and open this page again.");
    const able = capability();
    if (able.canTrainHere === "no") {
      problems.push(able.why);
    } else if (repoFound && uv && !ready) {
      const freeGb = this.#freeGb();
      problems.push(freeGb !== null && freeGb < 3
        ? `The training environment is not installed, and only ${freeGb.toFixed(1)} GB of disk space is free. Free a few gigabytes, then press Install.`
        : "The training environment is not installed yet. Press Install: it downloads about 350 MB and takes about 1.2 GB of disk space.");
    }
    return { repo: this.#repo, repoFound, uv, ready, ...able, tasks: this.#tasks(), problems };
  }

  /** Newest first. */
  jobs(): RlJob[] {
    return this.#jobs.map(copyOf);
  }

  /** Training runs on disk that hold at least one checkpoint, newest first: the app's own, then any made by hand in the clone. */
  async runs(): Promise<RlRun[]> {
    const found: RlRun[] = [];
    for (const root of this.#runRoots()) {
      for (const experiment of await list(root)) {
        for (const name of await list(path.join(root, experiment))) {
          const dir = path.join(root, experiment, name);
          const files = (await list(dir)).filter((f) => iterationOf(f) >= 0).sort((a, b) => iterationOf(a) - iterationOf(b));
          if (files.length === 0) continue;
          const newest = await fs.promises.stat(path.join(dir, files[files.length - 1]));
          found.push({ path: dir, task: this.#taskOfRun(dir), when: newest.mtime.toISOString(), checkpoints: files.map((f) => path.join(dir, f)) });
        }
      }
    }
    return found.sort((a, b) => b.when.localeCompare(a.when));
  }

  // ── Jobs ──────────────────────────────────────────────────────────────────

  /** Build the Python environment the clone's lockfile describes, in the app's data folder. */
  install(): RlJob {
    this.#requireRepo();
    return this.#start("install", null, ["sync", "--frozen", "--project", this.#repo], () => this.#venv);
  }

  /** A few iterations with a handful of robots: proves that the whole pipeline runs on this computer. */
  smoke(task: string): RlJob {
    this.#requireTask(task);
    this.#requireInstalled();
    return this.#train("smoke", task, SMOKE.envs, SMOKE.iterations);
  }

  /** A real run on this computer. Refused where there is no NVIDIA card to run it on. */
  train(task: string, options: { iterations?: number; envs?: number } = {}): RlJob {
    this.#requireTask(task);
    const able = capability();
    if (able.canTrainHere !== "yes") throw new RlError(able.why);
    this.#requireInstalled();
    const envs = wholeNumber(options.envs ?? FULL_ENVS, 1, 32768, "The number of robots");
    const iterations = options.iterations === undefined ? undefined : wholeNumber(options.iterations, 1, 200000, "The number of iterations");
    return this.#train("train", task, envs, iterations);
  }

  /**
   * Turn a checkpoint into the .onnx file the robot and the simulator load,
   * with the clone's own exporter: it bakes the observation normalizer in and
   * writes the task and the iteration into the file, which is how the shelf
   * knows what the network is for. Give a run's folder for its last
   * checkpoint, or one model_<N>.pt. `task` is only needed for a run this app
   * did not start.
   */
  exportOnnx(runOrCheckpoint: string, task?: string): RlJob {
    const checkpoint = this.#checkpoint(runOrCheckpoint);
    const run = path.dirname(checkpoint);
    const trainedFor = task ?? this.#taskOfRun(run);
    if (!trainedFor) throw new RlError("The app cannot tell which task this run was trained for. Choose the task and export again.");
    this.#requireTask(trainedFor);
    this.#requireInstalled();
    this.#uvWhenFree();
    const exports = path.join(this.#home, "exports");
    fs.mkdirSync(exports, { recursive: true });
    const out = path.join(exports, `${path.basename(run)}-${iterationOf(checkpoint)}.onnx`.replace(/[^A-Za-z0-9._-]+/g, "-"));
    // An earlier export of the same checkpoint must not pass for this one's.
    fs.rmSync(out, { force: true });
    // A checkpoint of the app's own is named relative to where the job runs, so the path the
    // exporter writes into the file's metadata does not carry the user's home folder.
    const inside = path.relative(fs.realpathSync(this.#home), checkpoint);
    const args = [
      "run", "--frozen", "--project", this.#repo, "python", path.join(this.#repo, "scripts", "export.py"), trainedFor,
      "--checkpoint-file", inside.startsWith("..") ? checkpoint : inside, "--num-envs", "1", "--onnx-file", out,
    ];
    return this.#start("export", trainedFor, args, () => {
      if (!fs.existsSync(out)) throw new RlError("The exporter finished without writing a file. The last lines of the log say what happened.");
      return out;
    });
  }

  /**
   * The command that runs a full training on Hugging Face's rented GPUs, for
   * the user to copy into a terminal. The app never runs it: it costs money
   * and uploads a copy of the clone.
   */
  cloudCommand(task: string): { command: string; notes: string[] } {
    this.#requireTask(task);
    const iterations = familyOf(task)?.iterations ?? 4000;
    const words = [
      "uv", "run", "train", task, "--env.scene.num-envs", String(FULL_ENVS), "--agent.max-iterations", String(iterations),
      "--hf-jobs", "--flavor", "l4x1", "--timeout", "12h",
    ];
    return {
      command: `cd ${quote(this.#repo)} && ${words.map(quote).join(" ")}`,
      notes: [
        "Run it yourself in a terminal: this app never starts a cloud job. The first time, uv also sets the trainer up inside your microduck_rl folder (in .venv), the way upstream does it.",
        "It costs money. Hugging Face bills Jobs by the minute to the account or organisation you pick when it asks. The l4x1 in this command is one NVIDIA L4 card, $0.80 an hour at the end of 2026, so the 12-hour limit caps it near $10. Check today's price at https://huggingface.co/docs/hub/jobs-pricing first.",
        `It runs ${iterations} iterations with ${FULL_ENVS} robots, what upstream plans for this kind of task, and is cut off after 12 hours whatever happens (--timeout). Change --agent.max-iterations to train for less or more.`,
        "You need a Hugging Face account with credit on it (a paid plan includes some), signed in on this computer with a token that may run Jobs: run “hf auth login” once.",
        "It also wants a Weights & Biases login (“wandb login”) to chart the run. Without one, add “--no-wandb --agent.logger tensorboard” to the command.",
        "It uploads a copy of your microduck_rl folder (every file git does not ignore, committed or not) to a private dataset on that account, and keeps saving checkpoints to a private model repository named after the run.",
        "When training finishes, the policy is exported into that repository as exported/policy.onnx: download it and add it to your shelf. If the run fails or the 12 hours run out first, there is no policy.onnx, only the checkpoints saved so far.",
        "Add “--dry-run” first to check your login and see what would be submitted: it uploads nothing and starts nothing. And run the smoke test here before paying for a run: it catches most mistakes for free.",
      ],
    };
  }

  /** Stop a running job, and everything it started. Asking again, or for a job that has ended, does nothing. */
  stop(id: string): void {
    const run = this.#running;
    if (!run || run.job.id !== id || run.stopping) return;
    run.stopping = true;
    this.#signal(run, "SIGTERM");
    // A trainer busy compiling can ignore the polite request for a long time.
    run.kill = setTimeout(() => this.#signal(run, "SIGKILL"), 5000);
  }

  // ── Starting and following a job ──────────────────────────────────────────

  #train(kind: "smoke" | "train", task: string, envs: number, iterations: number | undefined): RlJob {
    const args = ["run", "--frozen", "--project", this.#repo, "train", task, "--env.scene.num-envs", String(envs)];
    if (iterations !== undefined) args.push("--agent.max-iterations", String(iterations));
    // Runs chart themselves in local files: no account, nothing uploaded.
    args.push("--agent.logger", "tensorboard");
    // Without an NVIDIA card the trainer has to be told to use the processor, or it stops before the first iteration.
    if (!findProgram("nvidia-smi")) args.push("--gpu-ids", "None");
    const since = Date.now();
    return this.#start(kind, task, args, () => {
      const run = this.#newestRun(since);
      if (!run) throw new RlError("The trainer finished without saving a run. The last lines of the log say what happened.");
      return run;
    }, iterations ?? null);
  }

  /** The uv to start a job with. Throws when one cannot start now: another is running, or there is no uv. */
  #uvWhenFree(): string {
    if (this.#running) {
      throw new RlError(`${WHAT[this.#running.job.kind]} is still running. Wait for it to finish, or stop it first.`);
    }
    const uv = this.#uv();
    if (!uv) throw new RlError("uv, the tool that installs and runs the trainer, is not on this computer. Install it from https://docs.astral.sh/uv/ first.");
    return uv;
  }

  #start(kind: RlJob["kind"], task: string | null, args: string[], result: () => string, iterations: number | null = null): RlJob {
    const uv = this.#uvWhenFree();
    fs.mkdirSync(this.#home, { recursive: true });

    const job: RlJob = {
      id: randomBytes(4).toString("hex"),
      kind,
      task,
      state: "running",
      command: `cd ${quote(this.#home)} && UV_PROJECT_ENVIRONMENT=${quote(this.#venv)} uv ${args.map(quote).join(" ")}`,
      startedAt: new Date().toISOString(),
      endedAt: null,
      iteration: null,
      iterations,
      reward: null,
      history: [],
      log: [],
      result: null,
      error: null,
    };
    // Its own process group, so that stopping it stops the Python it starts too.
    let child: ChildProcess;
    try {
      child = spawn(uv, args, { cwd: this.#home, env: this.#env(uv), detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      throw new RlError(`uv could not be started: ${error instanceof Error ? error.message : String(error)}.`);
    }
    const run: Running = { job, child, stopping: false, samples: 0, stride: 1, announce: null, kill: null, result };
    this.#running = run;
    this.#jobs.unshift(job);
    this.#jobs.length = Math.min(this.#jobs.length, JOBS_KEPT);

    for (const stream of [child.stdout!, child.stderr!]) {
      // Each stream keeps the start of a line until the rest of it arrives.
      let partial = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        const lines = (partial + chunk).split(/\r\n|\n|\r/);
        partial = lines.pop() ?? "";
        this.#read(run, lines);
      });
      stream.on("end", () => this.#read(run, [partial]));
    }

    let ended = false;
    const end = (code: number | null, problem?: string): void => {
      if (ended) return;
      ended = true;
      this.#finish(run, code, problem);
    };
    child.on("error", (error) => end(null, `uv could not be started: ${error.message}.`));
    child.on("exit", (code) => {
      // Whatever it left behind goes too; then the pipes close and the last lines arrive.
      this.#signal(run, "SIGKILL");
      const anyway = setTimeout(() => end(code), 2000);
      child.once("close", () => {
        clearTimeout(anyway);
        end(code);
      });
    });

    process.on("exit", this.#onExit);
    for (const signal of DEADLY) process.on(signal, this.#onSignal);
    this.#save();
    this.emit("job", copyOf(job));
    return copyOf(job);
  }

  #read(run: Running, lines: string[]): void {
    const job = run.job;
    if (job.state !== "running") return;
    let progressed = false;
    for (const raw of lines) {
      const line = stripAnsi(raw).trimEnd();
      if (!line.trim()) continue;
      job.log.push(line);
      const said = parseTrainerLine(line);
      if (!said) continue;
      progressed = true;
      if ("reward" in said) {
        job.reward = said.reward;
        // One point in `stride` is kept, so a long run's curve stays evenly spaced.
        if (run.samples++ % run.stride === 0) job.history.push({ iteration: job.iteration ?? run.samples - 1, reward: said.reward });
        if (job.history.length > HISTORY_POINTS) {
          job.history = job.history.filter((_, i) => i % 2 === 0);
          run.stride *= 2;
        }
      } else {
        job.iteration = said.iteration;
        job.iterations = said.iterations;
      }
    }
    if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES);
    if (progressed) {
      this.#announce(run);
    } else {
      // Plain output is passed on a few times a second, not line by line.
      run.announce ??= setTimeout(() => this.#announce(run), 250);
    }
  }

  #announce(run: Running): void {
    if (run.announce) clearTimeout(run.announce);
    run.announce = null;
    this.emit("job", copyOf(run.job));
  }

  #finish(run: Running, code: number | null, problem?: string): void {
    const job = run.job;
    if (run.kill) clearTimeout(run.kill);
    job.endedAt = new Date().toISOString();
    if (run.stopping) {
      job.state = "stopped";
    } else if (code === 0 && !problem) {
      try {
        job.result = run.result();
        job.state = "done";
      } catch (error) {
        job.state = "failed";
        job.error = error instanceof Error ? error.message : String(error);
      }
    } else {
      job.state = "failed";
      job.error = problem ?? explain(job, code);
    }
    if (job.kind === "smoke" || job.kind === "train") {
      const dir = job.result ?? this.#newestRun(Date.parse(job.startedAt));
      if (dir) {
        const note = { task: job.task, startedAt: job.startedAt, command: job.command };
        quietly(() => fs.writeFileSync(path.join(dir, RUN_NOTE), JSON.stringify(note, null, 2) + "\n"));
        // A run that got as far as saving a checkpoint can be exported, however it ended.
        if (listSync(dir).some((file) => iterationOf(file) >= 0)) job.result = dir;
      }
    }
    this.#running = null;
    process.off("exit", this.#onExit);
    for (const signal of DEADLY) process.off(signal, this.#onSignal);
    this.#save();
    this.#announce(run);
  }

  /** Signal the job's whole process group. */
  #signal(run: Running, signal: NodeJS.Signals): void {
    const pid = run.child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // Already gone.
    }
  }

  /** The app is going away: whatever is running goes with it. */
  readonly #onExit = (): void => {
    if (this.#running) this.#signal(this.#running, "SIGKILL");
  };

  readonly #onSignal = (signal: NodeJS.Signals): void => {
    this.#onExit();
    // Nobody else is handling the signal: finish dying the way Node would have.
    if (process.listenerCount(signal) === 1) {
      process.off(signal, this.#onSignal);
      process.kill(process.pid, signal);
    }
  };

  // ── The pieces ────────────────────────────────────────────────────────────

  #uv(): string | null {
    if (this.#uvGiven) return isExecutable(this.#uvGiven) ? this.#uvGiven : null;
    return findProgram("uv");
  }

  #env(uv: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: [path.dirname(uv), ...searchDirs()].join(path.delimiter),
      UV_PROJECT_ENVIRONMENT: this.#venv,
      // A slow connection is no reason to abandon a 75 MB download.
      UV_HTTP_TIMEOUT: "300",
      // Lines arrive as they are printed, not when a buffer fills.
      PYTHONUNBUFFERED: "1",
      // Python's bytecode and git's index refresh stay out of the clone.
      PYTHONPYCACHEPREFIX: path.join(this.#home, "pycache"),
      GIT_OPTIONAL_LOCKS: "0",
      // The physics kernels Warp compiles on a first run are kept with the runs, not in the user's Library.
      WARP_CACHE_PATH: path.join(this.#home, "warp-cache"),
      // The trainer treats itself as already running remotely, so `--hf-jobs` can never submit from here.
      MICRODUCK_IN_HF_JOB: "1",
      WANDB_MODE: "disabled",
    };
    // An environment the server happens to run in is not the trainer's.
    delete env.VIRTUAL_ENV;
    return env;
  }

  #python(): string {
    return path.join(this.#venv, "bin", "python");
  }

  #installed(): boolean {
    return isExecutable(this.#python());
  }

  /** Ask the environment's Python whether the packages a run imports are all there, without importing them. */
  #packagesFound(): Promise<boolean> {
    const probe = "import importlib.util as u, sys; sys.exit(0 if all(u.find_spec(m) for m in ('mjlab_microduck', 'mjlab', 'torch', 'warp', 'mujoco_warp', 'rsl_rl')) else 1)";
    return new Promise((resolve) => {
      const child = spawn(this.#python(), ["-c", probe], { stdio: "ignore", timeout: 20000 });
      child.on("error", () => resolve(false));
      child.on("exit", (code) => resolve(code === 0));
    });
  }

  #freeGb(): number | null {
    try {
      const disk = fs.statfsSync(path.dirname(this.#home));
      return (disk.bavail * disk.bsize) / 1e9;
    } catch {
      return null;
    }
  }

  #tasks(): RlTask[] {
    try {
      return parseTaskIds(fs.readFileSync(path.join(this.#repo, TASKS_FILE), "utf8")).map(describeTask);
    } catch {
      return [];
    }
  }

  #requireRepo(): void {
    if (this.#tasks().length === 0) {
      throw new RlError(`The microduck_rl folder was not found at ${this.#repo}. Clone https://github.com/pollen-robotics/microduck_rl there first.`);
    }
  }

  #requireTask(task: string): void {
    this.#requireRepo();
    if (!this.#tasks().some((t) => t.id === task)) {
      throw new RlError(`“${task}” is not a task this copy of microduck_rl has. Choose one from the list.`);
    }
  }

  #requireInstalled(): void {
    if (!this.#installed()) throw new RlError("The training environment is not installed yet. Press Install first.");
  }

  /** Where runs are looked for: the app's own, then the clone's (made by hand with `uv run train`). */
  #runRoots(): string[] {
    return [path.join(this.#home, "logs", "rsl_rl"), path.join(this.#repo, "logs", "rsl_rl")];
  }

  /** The run folder made since `since`, when there is one. */
  #newestRun(since: number): string | null {
    const root = this.#runRoots()[0];
    let newest: { dir: string; at: number } | null = null;
    for (const experiment of listSync(root)) {
      for (const name of listSync(path.join(root, experiment))) {
        const dir = path.join(root, experiment, name);
        const at = fs.statSync(dir).birthtimeMs;
        // A second of slack: folder times are coarser than the clock on some disks.
        if (at >= since - 1000 && (!newest || at > newest.at)) newest = { dir, at };
      }
    }
    return newest?.dir ?? null;
  }

  /** The task a run was trained for: what the app noted when it ran it, else the base task of the experiment its folder is filed under. */
  #taskOfRun(dir: string): string | null {
    try {
      const noted = (JSON.parse(fs.readFileSync(path.join(dir, RUN_NOTE), "utf8")) as { task?: unknown }).task;
      if (typeof noted === "string") return noted;
    } catch {
      // Not one of the app's runs.
    }
    const experiment = path.basename(path.dirname(dir));
    return this.#tasks().find((t) => familyOf(t.id)?.experiment === experiment)?.id ?? null;
  }

  /** The checkpoint a path from the UI names. Only files inside the folders runs are kept in are accepted. */
  #checkpoint(runOrCheckpoint: string): string {
    const missing = new RlError("That is not a training run or checkpoint this app knows. Choose one from the list of runs.");
    let real: string;
    try {
      real = fs.realpathSync(runOrCheckpoint);
    } catch {
      throw missing;
    }
    const inside = this.#runRoots().some((root) => {
      try {
        return real.startsWith(fs.realpathSync(root) + path.sep);
      } catch {
        return false;
      }
    });
    if (!inside) throw missing;
    if (fs.statSync(real).isFile()) {
      if (iterationOf(real) < 0) throw missing;
      return real;
    }
    const files = listSync(real).filter((f) => iterationOf(f) >= 0).sort((a, b) => iterationOf(a) - iterationOf(b));
    if (files.length === 0) throw new RlError("That run has not saved a checkpoint yet, so there is nothing to export.");
    return path.join(real, files[files.length - 1]);
  }

  // ── Remembering ───────────────────────────────────────────────────────────

  /** Write the job list down. A full disk must not take the app with it: the list stays in memory. */
  #save(): void {
    const file = path.join(this.#home, "jobs.json");
    const temp = `${file}.${process.pid}.tmp`;
    // The process group of a running job is kept so that a later start can clean up after a crash.
    const text = JSON.stringify({ jobs: this.#jobs, pid: this.#running?.child.pid ?? null }) + "\n";
    quietly(() => {
      fs.writeFileSync(temp, text);
      fs.renameSync(temp, file);
    });
  }

  /** Load the job list. A job still marked as running was cut off when the app last closed: stop what is left of it. */
  #restore(): void {
    let saved: { jobs?: RlJob[]; pid?: number | null };
    try {
      saved = JSON.parse(fs.readFileSync(path.join(this.#home, "jobs.json"), "utf8")) as typeof saved;
    } catch {
      return;
    }
    this.#jobs = Array.isArray(saved.jobs) ? saved.jobs : [];
    const cutOff = this.#jobs.filter((job) => job.state === "running");
    if (cutOff.length === 0) return;
    if (typeof saved.pid === "number" && this.#isOurs(saved.pid)) {
      try {
        process.kill(-saved.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    for (const job of cutOff) {
      job.state = "stopped";
      job.endedAt = new Date().toISOString();
      job.error = "The app closed while this was running, so it was stopped.";
    }
    this.#save();
  }

  /** Whether a process id still belongs to a job of this app: its command line names the clone or the environment. */
  #isOurs(pid: number): boolean {
    try {
      const command = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
      return command.includes(this.#repo) || command.includes(this.#venv);
    } catch {
      return false;
    }
  }
}

/** Signals that end the app, and with it the job. */
const DEADLY: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

const copyOf = (job: RlJob): RlJob => ({ ...job, history: [...job.history], log: [...job.log] });

/** For bookkeeping that is not worth failing over. */
function quietly(work: () => void): void {
  try {
    work();
  } catch {
    // Carry on without it.
  }
}

async function list(dir: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(dir);
  } catch {
    return [];
  }
}

function listSync(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function wholeNumber(value: number, min: number, max: number, what: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RlError(`${what} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

/** Why a job failed, in a sentence, from what it printed last. */
function explain(job: RlJob, code: number | null): string {
  const tail = job.log.slice(-40).join("\n");
  if (/No space left on device/i.test(tail)) return "The disk is full. Free some space and try again.";
  if (/Could not resolve host|error sending request|Failed to fetch|Temporary failure in name resolution|dns error/i.test(tail)) {
    return "The download failed: check the internet connection and try again.";
  }
  if (code === null || /MemoryError|Killed: 9|out of memory/i.test(tail)) {
    return "It was cut short, most likely for lack of memory. Close other apps and try again.";
  }
  return `It stopped with an error (code ${code}). The last lines of the log say what went wrong.`;
}
