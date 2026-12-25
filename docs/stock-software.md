# The software a Microduck comes with

Before replacing or building on the duck's software, it helps to know what is there. This is a map of it, written from reading Pollen Robotics' public source. It is the background for every choice micro-penguin-duck makes about talking to the robot.

**How much to trust it.** Everything here comes from source code and documents, read at the commits listed at the end. None of it has been checked on a physical robot, and the robot you receive may run a newer release. Where something is a deduction, it says so.

## The robot in one paragraph

About 25 cm tall and 800 g. Fifteen Dynamixel XL330 servos on one bus: five per leg, four in the neck and head, one for the beak. A Rockchip RK3566 computer with 1 GB of memory and 64 GB of storage, a camera, a distance sensor in the head, a speaker, NFC readers, Wi-Fi and Bluetooth. The balance sensor sits on the power board and answers on the servo bus like a sixteenth servo. The battery is a camcorder-style 2-cell pack with no fuel gauge: charge is estimated from the voltage the servos report, and at 6.6 V the robot sits down and powers itself off.

## The system underneath

- **Microduck OS** is a custom Linux built with Yocto. There are two copies of the system on the disk (A and B); an update writes the idle copy and switches to it, and switches back if the new one fails its health check.
- **The system is read-only.** Nothing written outside one folder survives.
- **`/var/lib/robot` is the one folder that persists**, across restarts and across system updates. Wi-Fi passwords, the robot's name, your settings layer (`/var/lib/robot/robotd.toml`), downloaded policies and anything you add live there. A full reflash erases it.
- **No secure boot was found** in the build: the boot chain does not verify signatures. The update system, however, accepts only bundles signed by Pollen.
- **You have root.** The account is `microduck`, password `microduck`, with `sudo`. SSH answers on the USB-C link (the robot is `192.168.42.1`), and that port is inside the head. Without opening the robot: hold the RESET pinhole on the face for five seconds and SSH opens on Wi-Fi for thirty minutes.

## The programs that run the robot

Each is a separate service with its own socket in `/run`. They speak the same protocol (below).

| Program | What it does |
| --- | --- |
| `robotd` | The body. Reads the servos and balance sensor and runs the walking networks fifty times a second; catches falls; plays sounds; owns every `robot.*` command. Runs as root. |
| `configd` | Wi-Fi, the robot's name and looks, restart, gamepad pairing, the face button. |
| `updaterd` | Downloads: new releases of these programs, policies from Hugging Face, system updates. |
| `btd` | Bluetooth, and the sign-in that goes with it. |
| `duck-gateway` | The only doors open to your network: TCP ports 9443 and 9444. |
| `mediad` | Camera, live video, and the control channel that rides with it. Listens only inside the robot. |
| `padd`, `netpadd` | A Bluetooth gamepad, or one over the network (off by default), turned into drive commands. |
| `autod`, `mapd`, `tofd` | Wandering by itself, the map it keeps, the distance sensor. |
| `nfcd` | NFC tags (tap one to switch modes) and the e-ink badge. |

Two command-line tools go with them: `robotctl` on the robot, and `duckctl` on a laptop (Bluetooth first).

## How you talk to it

**JSON-RPC 2.0, one JSON object per line.** No web API, no broker. On the robot it is a Unix socket per program (`/run/robotd.sock` for the body).

**You send intentions, never joint angles.** There is no command that sets a motor. The ones that matter:

| Command | Meaning |
| --- | --- |
| `robot.move {vx, vy, vyaw}` | Walk: forward and sideways speed in m/s, turn rate in rad/s. Sent again 20 to 50 times a second; the robot stops by itself 500 ms after the last one. |
| `robot.head`, `robot.look`, `robot.pose`, `robot.mouth` | Where the head points, how the body leans, the beak. |
| `robot.do {skill}` | A one-shot: `sit_toggle`, `ground_pick`, `kick_left`, `kick_right`, an emotion, or a skill you added. |
| `robot.enable`, `robot.init`, `robot.rest`, `robot.relax`, `robot.stop` | Stand up, sit down, go limp, stop walking. A freshly started `robotd` is always limp. |
| `robot.setMode {mode}` | `walk` or `roller` (the wheels). |
| `robot.loadPolicy`, `robot.setSkill`, `robot.removeSkill`, `robot.policies` | Which networks run (below). |
| `robot.subscribe` | A stream of the robot's state. |
| `robot.sound`, `robot.health` | Play a clip; ask how it is. |

Because the head and body commands are fed to the walking network as inputs, a network that ignores them makes them do nothing.

## The doors, and what each lets through

This is the part that shapes a third-party app. Each way in has its own list of allowed commands.

| Way in | How you prove who you are | Lets through | Refuses |
| --- | --- | --- | --- |
| Unix socket on the robot (or forwarded over SSH) | Being in the `robot` group | Everything | Nothing |
| Bluetooth | The setup code printed on the robot (or a six-digit PIN on a robot without one) | Stand, sit, tricks, sounds, wheels, loading networks, Wi-Fi setup, updates | Driving (`robot.move`, head, pose), `robot.stop`, the state stream |
| Wi-Fi lane, TCP 9444 | The setup code | The same list as Bluetooth | The same |
| WebRTC, through TCP 9443 | The setup code | Driving, the state stream, live video, loading networks | Switching to wheels |
| UDP 4210 gamepad | Nothing at all; off by default | Drive commands | |

The setup code looks like `md1:<robot name>:<64 hex digits>`. Ports 9443 and 9444 start with a Noise handshake (`Noise_NNpsk0_25519_ChaChaPoly_SHA256`) keyed by it, then carry an encrypted byte stream. A web page cannot open such a connection by itself, which is why a browser app needs a helper program beside it or on the robot.

Two consequences:

- **No single remote door does everything.** Wi-Fi and Bluetooth cannot drive; WebRTC cannot switch to wheels. The official phone app uses more than one.
- **The socket on the robot has no restrictions**, so software running *on* the duck can do everything through one connection. That is the reason micro-penguin-duck installs itself there.

Nothing needs the cloud on your own network. Signing in to Hugging Face adds remote access from outside the house and policy downloads.

## The control loop

Fifty times a second `robotd` reads all the servos and the balance sensor in one bus transaction, decides, and writes fifteen target positions.

**What a network sees** (the shape every shipped network uses, 61 numbers in and 14 out):

| Numbers | What |
| --- | --- |
| 3 | How fast the body is turning (gyro), rad/s |
| 3 | Which way is down, as the body feels it |
| 14 | Joint positions, measured from the standing pose (all joints but the beak) |
| 14 | Joint speeds |
| 14 | What the network said last time |
| 13 | The command: walk speeds (3), head targets (4), body lean and height (6) |

Values are raw SI units; any normalising is baked into the network file. A newer shape adds the beak: 65 in, 15 out, marked `layout = "mouth-v1"` in the file. The robot refuses any other shape.

**What it does with the answer:** `target = standing pose + scale × action`, then a low-pass filter (0.5 on the head, 0.7 on the legs). The scale is 0.9 walking and 0.8 on wheels, adjusted for battery voltage. The trainer, as published, trains with scale 1.0 and no filter, so the robot's defaults do not quite match training; a self-trained network should be tried with the robot's settings in the loop before it goes on a robot.

**Safety, as built:** the walk command expires after 500 ms. A fall reflex softens the joints when a fall is certain and stands the robot back up, and it is switched off for the length of any skill. A small network notices the robot being picked up and pauses the legs. The only joint limit in software is ±180°. There is no emergency stop as such: `robot.stop` stops walking, `robot.rest` sits, `robot.relax` cuts power to the motors and the robot drops.

## Policies: the robot's networks

- **Seven slots**: `walk`, `stand`, `sitstand`, `ground_pick`, `kick_left`, `kick_right`, `roulade`. The shipped set is ten ONNX files from [pollen-robotics/microduck-policies](https://huggingface.co/pollen-robotics/microduck-policies), version v12, kept in `/opt/robot/policies/current/`.
- **Replace a slot**: `robot.loadPolicy {slot, path}`. Checked, remembered and swapped while the robot runs. Without a path, the slot goes back to the official file.
- **Add a skill**: `robot.setSkill {name, path, duration}`, then `robot.do {skill: name}`.
- **The file has to be on the robot first.** No command carries file bytes. It gets there by `scp`, or the robot downloads it from Hugging Face with `policy.fetch` (other people's repositories are refused unless a setting on the robot allows them).
- **The check is the file itself**: one input named `obs`, 32-bit floats, one of the two shapes. Nothing is signed.
- **Where to keep yours**: under `/var/lib/robot/`, the folder that persists.

## Wheels

The wheel add-on is a pair of passive in-line skates: two free wheels per foot, no motor, no sensor. The legs push, the way a skater does. **Nothing detects whether they are fitted**; "roller mode" is a software switch (`robot.setMode {mode: "roller"}`, a config key, or an NFC tag) that swaps the walking networks for skating ones and changes a few limits. On wheels the robot will not sit, will not wander by itself, and gets up after a fall with the walking network before handing back to the skating one. To the skating network, forward speed is a throttle and the turn command is a heading error.

## Updates and getting back

- **System updates** come as signed bundles into the idle A/B copy. The programs above have their own updater, which the shipping image has switched off.
- **Your own files in `/var/lib/robot` survive** updates. A start-up entry you add under `/etc` does not, because `/etc` is part of the system copy.
- **Recovery, mildest first**: restart; switch back to the other system copy; reflash the stock image over the USB-C port inside the head with Pollen's script (`microduck_yocto/docs/flashing.md`, using `rkdeveloptool`). A reflash erases `/var/lib/robot`; the setup code and serial number are kept.
- **There is no factory reset** short of a reflash.

## What this means for micro-penguin-duck

| What you want | What it takes | In the app |
| --- | --- | --- |
| Your own moves and networks on the duck | Nothing replaced: stock commands over any door | **Send to duck** |
| Your own remote, served by the duck, with full control | One extra service in `/var/lib/robot`, talking to `robotd`'s socket | **Flash now** |
| Only your own software | A new system image, and your own replacement for `robotd`: the fall reflex, the bus, the fifty-times-a-second loop | Described on the Duck page; not done by the app |

The second row is why "Flash now" adds to the duck's software and replaces none of it. Take `robotd` away and the duck cannot stand.

## Not known until a duck is on the desk

- Which board and which software release a delivered robot has, and whether that release accepts the 65-number networks.
- Whether programs may be started from `/var/lib/robot` (it could be mounted to forbid that).
- Whether the RESET pinhole opens SSH the way the source says.
- How a self-trained network behaves with the robot's action scale and filter.
- How long one bus cycle really takes with a second program asking `robotd` for state.

## Sources

Read in December 2026, at these commits:

| Repository | Commit | What it holds |
| --- | --- | --- |
| [pollen-robotics/microduck](https://github.com/pollen-robotics/microduck) | `40f02ee9a4` | The programs on the robot, `robotctl`, `duckctl` |
| [pollen-robotics/microduck_yocto](https://github.com/pollen-robotics/microduck_yocto) | `457af13a54` | The operating system and how it is flashed |
| [pollen-robotics/microduck-app](https://github.com/pollen-robotics/microduck-app) | `0fa9c0dadd` | The official phone app |
| [pollen-robotics/microduck-companion](https://github.com/pollen-robotics/microduck-companion) | `0a7412c04e` | The official desktop app |
| [pollen-robotics/microduck_rl](https://github.com/pollen-robotics/microduck_rl) | `5cb94acc14` | The trainer and the robot model |

Good places to start in them: `microduck/duck-ipc-proto/src/lib.rs` (every command), `microduck/btd/src/route.rs` (what Bluetooth and the Wi-Fi lane allow), `microduck/duck-control/src/obs.rs` (what a network sees), `microduck/robotd/src/control.rs` (what happens to its answer), and `microduck_yocto/docs/flashing.md`.
