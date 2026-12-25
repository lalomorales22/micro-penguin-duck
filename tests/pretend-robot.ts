// A pretend robot computer for the installer's tests: a folder that stands in
// for the duck's disk, and stand-ins for the handful of system tools the
// installer calls (systemctl, robotctl, mount…). The installer's own command
// lines are run for real, by a real shell, against that folder — so a quoting
// mistake or a wrong order of steps fails here, not on a duck.
//
// It can be reached two ways: directly (LocalShell), or through a real SSH
// server speaking to the installer's real SSH client.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { RobotShell, RunOptions, RunResult } from "../server/robot/flash.ts";

const TOOLS: Record<string, string> = {
  // Who am I: root under the pretend sudo, the operator otherwise.
  id: `case "$1" in -u) [ -n "$FAKE_ROOT" ] && echo 0 || echo 1000;; -un) [ -n "$FAKE_ROOT" ] && echo root || echo microduck;; -Gn) echo "microduck robot sudo";; esac`,
  uname: `[ -f "$FAKE/flags/x86" ] && echo x86_64 || echo aarch64`,
  robotctl: `case "$1" in health) if [ -f "$FAKE/flags/unhealthy" ]; then echo "degraded: servo 12 does not answer"; exit 1; fi; echo "healthy - battery 7.6 V (62%)";; version) echo "robotd 0.25.1";; esac`,
  "microduck-osupdate": `echo "$@" >> "$FAKE/log/osupdate"`,
  stat: `[ -e "$3" ] || exit 1; case "$2" in %G) echo robot;; *) echo "robot 660";; esac`,
  findmnt: `[ -f "$FAKE/flags/noexec" ] && echo "rw,noexec,relatime" || echo "rw,relatime"`,
  ss: `[ -f "$FAKE/flags/port-busy" ] && echo "LISTEN 0 128 0.0.0.0:4747 0.0.0.0:*"; true`,
  df: `[ -f "$FAKE/flags/full" ] && printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 1000 1000 0 100%% /var\\n' || printf 'Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev/x 8000000 100 7000000 1%% /var\\n'`,
  sha256sum: `shasum -a 256 "$@"`,
  install: `shift; for a in "$@"; do case "$a" in /*) mkdir -p "$a";; esac; done`,
  journalctl: `echo "error: something broke at start"`,
  mount: `[ -z "$FAKE_ROOT" ] && { echo "mount: only root can do that" >&2; exit 32; }; [ -f "$FAKE/flags/readonly-stuck" ] && [ "$2" = "remount,rw" ] && { echo "mount: / is write-protected" >&2; exit 32; }; echo "$2" >> "$FAKE/log/mount"`,
  sync: `true`,
  systemctl: `echo "$@" >> "$FAKE/log/systemctl"
case "$1" in
  is-active) cat "$FAKE/unit-state" 2>/dev/null || echo inactive;;
  restart|start) [ -z "$FAKE_ROOT" ] && exit 1; if [ -f "$FAKE/flags/crash" ]; then echo failed > "$FAKE/unit-state"; else echo active > "$FAKE/unit-state"; fi;;
  stop) echo inactive > "$FAKE/unit-state";;
  enable) mkdir -p "$FAKE/etc/systemd/system/multi-user.target.wants" && ln -sf "../$2" "$FAKE/etc/systemd/system/multi-user.target.wants/$2";;
  disable) rm -f "$FAKE/etc/systemd/system/multi-user.target.wants/$2";;
esac`,
  // sudo -S -p '' sh -c '<command>': the password comes first on standard input.
  // Called by root (sudo -u <user> -g <group> <command>) it asks for nothing and the command runs as that user.
  sudo: `if [ -n "$FAKE_ROOT" ]; then
  while [ $# -gt 0 ]; do case "$1" in -u|-g) shift 2;; *) break;; esac; done
  FAKE_ROOT= exec "$@"
fi
IFS= read -r given; [ "$given" = "$FAKE_PASSWORD" ] || { echo "Sorry, try again." >&2; exit 1; }; shift 3; FAKE_ROOT=1 SUDO_USER=microduck exec "$@"`,
};

/** Absolute places on the duck, moved inside the pretend disk. */
const PLACES = /(?<![\w./-])\/(var\/lib|run\/systemd|run\/robotd\.sock|etc\/systemd|etc\/os-release|proc\/device-tree)/g;

export class PretendRobot {
  /** The folder that stands in for the duck's disk. */
  readonly root: string;
  readonly password = "microduck";
  /** Commands that were run as root. */
  readonly asRoot: string[] = [];

  constructor() {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), "mpd-pretend-"));
    for (const dir of ["bin", "flags", "log", "var/lib/robot", "run/systemd/system", "etc/systemd/system", "proc/device-tree"]) fs.mkdirSync(path.join(this.root, dir), { recursive: true });
    for (const [name, body] of Object.entries(TOOLS)) fs.writeFileSync(path.join(this.root, "bin", name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(this.root, "proc/device-tree/compatible"), "pollen,microduck-face-board-v1\0rockchip,rk3566\0");
    fs.writeFileSync(path.join(this.root, "etc/os-release"), 'PRETTY_NAME="Microduck OS 1.4.2"\nBUILD_ID=20261201\n');
    fs.writeFileSync(path.join(this.root, "run/robotd.sock"), "");
    fs.writeFileSync(path.join(this.root, "var/lib/robot/robotd.toml"), '[policy]\nmode = "walk"\n');
    fs.writeFileSync(path.join(this.root, "var/lib/robot/walk.onnx"), "not really a policy");
  }

  flag(name: string, on = true): void {
    const file = path.join(this.root, "flags", name);
    if (on) fs.writeFileSync(file, "");
    else fs.rmSync(file, { force: true });
  }

  log(name: "systemctl" | "mount" | "osupdate" | "app"): string[] {
    try {
      return fs.readFileSync(path.join(this.root, "log", name), "utf8").replaceAll(this.root, "").trim().split("\n");
    } catch {
      return [];
    }
  }

  /** Does this path exist on the pretend duck? */
  has(place: string): boolean {
    return fs.existsSync(path.join(this.root, place));
  }

  read(place: string): string {
    return fs.readFileSync(path.join(this.root, place), "utf8").replaceAll(this.root, "");
  }

  /** Run a command line the way the duck's shell would. */
  exec(command: string, root: boolean, input: RunOptions["input"], onOut: (chunk: Buffer) => void, onErr: (chunk: Buffer) => void): Promise<number> {
    const line = command.replace(PLACES, `${this.root}/$1`);
    if (root || /^sudo /.test(command)) this.asRoot.push(command);
    return new Promise((resolve) => {
      const child = spawn("/bin/sh", ["-c", line], {
        env: { PATH: `${path.join(this.root, "bin")}:/usr/bin:/bin`, FAKE: this.root, FAKE_PASSWORD: this.password, ...(root ? { FAKE_ROOT: "1", SUDO_USER: "microduck" } : {}), COPYFILE_DISABLE: "1" },
      });
      child.stdout.on("data", onOut);
      child.stderr.on("data", onErr);
      child.on("close", (code) => resolve(code ?? 255));
      child.stdin.on("error", () => undefined);
      if (!input) child.stdin.end();
      else if (Buffer.isBuffer(input)) child.stdin.end(input);
      else input.pipe(child.stdin);
    });
  }

  /** A shell straight onto the pretend duck. */
  shell(): RobotShell {
    return {
      fingerprint: "SHA256:pretend",
      close: () => undefined,
      run: async (command: string, options: RunOptions = {}): Promise<RunResult> => {
        const out: Buffer[] = [], err: Buffer[] = [];
        const code = await this.exec(command, options.sudo === true, options.input, (chunk) => (options.output ? options.output.write(chunk) : out.push(chunk)), (chunk) => err.push(chunk));
        return { code, out: Buffer.concat(out).toString("utf8"), err: Buffer.concat(err).toString("utf8") };
      },
    };
  }

  /** The pretend duck behind a real SSH server, on a free local port unless one is named. */
  async listen(port = 0): Promise<{ port: number; close(): Promise<void> }> {
    const ssh2 = await import("ssh2");
    const { Server, utils } = ssh2.default ?? ssh2;
    const key = utils.generateKeyPairSync("ed25519");
    const server = new Server({ hostKeys: [key.private] }, (client) => {
      client.on("error", () => undefined);
      client.on("authentication", (ctx) => {
        if (ctx.method === "password" && ctx.username === "microduck" && ctx.password === this.password) ctx.accept();
        else ctx.reject(["password"]);
      });
      client.on("ready", () => {
        client.on("session", (accept) => {
          accept().once("exec", (acceptExec, _reject, info) => {
            const stream = acceptExec();
            void this.exec(info.command, false, stream, (chunk) => stream.write(chunk), (chunk) => stream.stderr.write(chunk)).then((code) => {
              stream.exit(code);
              stream.end();
            });
          });
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", resolve);
    });
    return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(() => resolve())) };
  }

  dispose(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}
