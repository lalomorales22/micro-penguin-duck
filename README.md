# micro-penguin-duck

A workshop for the [Microduck](https://github.com/pollen-robotics/microduck), Pollen Robotics' small walking robot. Drive it, build moves for it, ask an AI to write moves, and train it, in a physics simulator today and on the real duck when it arrives.

[![The simulated Microduck walking a curve as one stick is pushed, then getting a shove](docs/media/demo.gif)](https://lalomorales22.github.io/micro-penguin-duck/)

**[Watch the full demo and see the screenshots](https://lalomorales22.github.io/micro-penguin-duck/)**

The duck in the simulator is not a cartoon of the robot. It is Pollen's own MuJoCo model, walking on Pollen's own neural networks, run fifty times a second the way the robot runs them. A move is a list of the same commands the real duck takes, so what plays in the app is what gets sent.

> **Where this stands.** Everything here runs and is tested against the simulator and against stand-ins for the robot. Nothing has been run on a physical Microduck yet: mine has not arrived. The parts that wait for hardware are listed under [What is and is not tested](#what-is-and-is-not-tested).

## Install and start

You need [Node.js](https://nodejs.org) 24 or newer and git. It is built and tested on macOS (Apple Silicon); Linux should work and is untested.

```sh
git clone https://github.com/lalomorales22/micro-penguin-duck
cd micro-penguin-duck
./install.sh      # once: packages, the robot model, the official networks, the build
./start.sh        # opens http://localhost:4747
```

`./start.sh` runs the install by itself the first time, so that one line is enough. On a Mac you can also double-click **Start micro-penguin-duck.command** in Finder.

The install downloads three things: the npm packages, Pollen's robot model (from [microduck_rl](https://github.com/pollen-robotics/microduck_rl)), and Pollen's official policy set (from Hugging Face, each file checked against a pinned SHA-256). The model and the policies are Pollen's, so they are fetched from their source and are not part of this repository.

| Start it with | What it does |
| --- | --- |
| `./start.sh` | Opens the app on port 4747 |
| `./start.sh --port 5000` | Uses another port |
| `./start.sh --no-open` | Does not open a browser |
| `./start.sh --name studio.local` | Shows phones this name in the address and QR code, in place of the computer's numbers |
| `./start.sh --data ~/duck-data` | Keeps moves and settings somewhere else (default: `data/` in this folder) |
| `./start.sh --host 127.0.0.1` | Only this computer can reach it (default: your whole network, behind a code) |
| `./start.sh --dev` | Rebuilds the screens live while you edit them |

### On your phone

Open the **Duck** page and point the phone's camera at the QR code. The phone must be on the same Wi-Fi. Other devices need the eight-character code shown there (the QR carries it); the computer running the app does not.

## What is in it

### Play: the remote

Two sticks, the trick buttons, a beak, and a Stop that always works. **Push** shoves the simulated duck so you can watch it recover; the floor menu adds a ball or an obstacle course. **Record** turns what you drive into a move.

![The Play page: the simulated duck beside two sticks and a row of tricks](docs/media/play.webp)

### Wheels

The Microduck's clip-on wheels are a separate accessory with their own walking networks. Switch **Feet / Wheels** and the app loads the skating networks, the wheel moves and the wheel limits (on wheels the head and body stay still, because moving them tips the duck).

![The duck on its wheel add-ons, rolling](docs/media/wheels.webp)

### Moves and galleries

Every move is kept with the track the simulator measured for it, so the gallery shows where each one goes. Sort moves into galleries, open one to see its steps and what each step did, edit a copy, or build one from nothing. Moves can be saved to a file and added from one.

![The move gallery, each tile drawn as its measured track](docs/media/moves.webp)
![The move editor with one step open](docs/media/editor.webp)

### Ask for a move

Type what the duck should do. A model writes it as steps, the simulator plays it, the measurements go back to the model for one correction, and only then do you see it, with the measured path. Three choices for who writes:

- **A model on your network**, served by [Ollama](https://ollama.com) on this computer or another one at home. Nothing leaves the house. On the AI page, type the other computer's address (`mac-mini.local:11434`) or press *Find it for me*. Models of 8 to 30 billion parameters write good moves. Small ones (2 to 4 billion) are quick and miss often.
- **Claude**, over the internet. The most reliable choreographer; each request costs a little. See [Using Claude](#using-claude).
- **Nobody.** No AI and no network: the app is a plain remote, and the ask box searches your saved moves.

![A move the model wrote, with the path the simulator measured](docs/media/ask.webp)

### Train: practice

Practice is reinforcement learning at the size of one move. The simulated duck tries the move again and again, changes how long it walks and how it steers, and keeps what lands closer to the goal you set. Twelve rounds take about a minute. In the demo, the starter square ends 28 cm from where it began; after practice the best try ends 4 cm away, and played again with different luck, 13 cm. The app shows both numbers, because the best try is always a little lucky.

![Before and after tracks and the learning curve of a practice session](docs/media/practice.webp)

### Train: teach a skill

New skills (a kick, a sit, a walk) are neural networks trained with reinforcement learning. The app drives Pollen's own trainer, [microduck_rl](https://github.com/pollen-robotics/microduck_rl): it installs the environment into the app's data folder, starts runs, shows the rounds and the score, and turns a finished run into a network on your shelf.

- **Try the pipeline** trains five rounds with 64 simulated ducks. It proves the whole chain on any computer. The network it makes has learned nothing yet.
- **Train** appears on a machine with an NVIDIA graphics card. A real run needs 100 to 400 million simulated steps; on a laptop processor that is days to weeks.
- **Train on rented GPUs** writes the Hugging Face Jobs command for you to read and run yourself. The app never starts it, because it costs money.

It needs [uv](https://docs.astral.sh/uv/) and a copy of `microduck_rl`. It looks for one next to this folder (`../microduck_rl`), then uses the copy the install fetched into `.cache/`; set `MICRODUCK_RL` to point it somewhere else. The copy is not modified.

![The trainer running five rounds of reinforcement learning](docs/media/teaching.webp)

### Train: brains

The shelf of networks: the ten the duck comes with, and yours. Add an `.onnx` file trained anywhere, try it on the simulated duck, use it in place of one of the duck's own, and send it to a duck.

![The shelf of networks, with one of the user's own ready to send](docs/media/brains.webp)

**Get one from Hugging Face.** People publish Microduck networks there: hops, rolls, dances, new ways of walking. Type a word to search, or paste a repo's name or link (`joanfox/microduck-happy-hop`). The app reads the repo's manifest to learn what the network is, downloads it, tries it on a simulated duck, and puts it on your shelf with what happened, where it came from and its licence. When the repo leaves something open (which of several files, what the network is for, how long a pose is held and with which numbers), the app asks and does not guess.

![A search for "hop" on Hugging Face; the first result was fetched, tried three times in the simulator, and is ready to try on Play](docs/media/hub.webp)

What it can take:

- **A trick**: it runs once and stops by itself. It becomes a button on Play.
- **A pose**: a network that holds something until it is told to stop, like standing on one foot. It becomes a button with a length and the three numbers its author describes. The same network can sit on the shelf twice with different numbers, under names of your own.
- **A way of moving**: a walking gait, or a skating one for wheels. Switch it on from the shelf and the stick steers it.
- **One of the duck's own jobs**: sitting down and standing up, the bow to the floor, getting back up.
- **A network with a memory** (a recurrent one, with `h_in` and `c_in`), in any of those roles. Its memory is cleared each time it starts, as on the robot.

Three things to know. The app contacts huggingface.co only when you search or press *Get it*; it never signs in and sends no token, so private and gated repos are out of reach. What it says about a network is what its author wrote, and almost all of these were trained in simulation and never run on a real duck; some state no licence. And the try-out is a rehearsal on a flat simulated floor: a good one is a reason to look closer, not a promise.

### Duck: pairing and Flash now

![The Duck page: who is on stage, the phone code, the practice duck](docs/media/duck.webp)

- **A practice duck.** The simulator behind the real robot's own protocol (JSON-RPC over a Unix socket, the way `robotd` speaks it). Put it on stage and every stick, trick, move and network travels exactly as it will to the robot.
- **Your duck, over Wi-Fi.** Connects to a stock duck with its setup code, over the encrypted lane the official app uses. The stock lane allows actions (wake, rest, tricks, sounds, switching to wheels) and refuses live driving, so the sticks need the next option.
- **Flash now.** Puts this app on the duck itself, beside the stock software, so the duck serves the remote from its own address and no computer is needed. It checks the duck first, backs up its settings, installs, confirms the app answers, and can take everything off again. Nothing in the stock system is replaced.
- **Replacing the whole system** is described on that page as text only. The app does not do it.

![Flash now, having installed the app on a pretend duck](docs/media/flash.webp)

### On a phone

The same app, laid out for a thumb on each stick.

![Three phones showing the same duck](docs/media/phones.webp)

## Using Claude

The app uses the official Anthropic SDK, so it finds your credentials the way the SDK does. On the computer that runs the app:

```sh
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

Or paste an API key on the AI page; it is kept in `data/secrets.json` on that computer (readable only by you) and is never sent to a browser. A key can only be set from the computer itself, not from a phone.

The default model is Claude Opus 5.6, which needs 30-day data retention on your Anthropic organization; Sonnet 5.6 and Haiku 5.5 are on the same menu. If Claude declines a request, the API may answer with another Claude model (server-side fallbacks are on). Your request, the move being changed and the simulator's numbers are what is sent.

## Before the duck arrives

Two stand-ins let you rehearse everything:

```sh
npm run practice-duck    # the simulator behind the robot's wire format, on a Unix socket
npm run pretend-duck     # a whole pretend duck for Flash now: an SSH server, a disk, a control service
```

The pretend duck prints three steps: start the app on another port, type `127.0.0.1` into Flash now with port 2222, then Check and Install. The app really copies itself over SSH, unpacks, starts and answers; *Take it off the duck* really removes it. `npm run build-onboard` builds the program that goes on the duck (it needs [Bun](https://bun.sh)).

## When the duck arrives

In this order, each step a smaller risk than the next:

1. **Wi-Fi.** On the Duck page, connect with the duck's address and setup code. Wake it, make it sit, play a sound.
2. **Flash now → Check the duck.** It changes nothing. Read what it reports about the duck's disk and system.
3. **Install.** Then open the address it gives you on your phone.
4. **Drive**, on the floor, with a hand near the duck. Then moves, then your own networks.

Flash now needs a shell on the duck. Out of the box that is over USB (`192.168.42.1`), or over Wi-Fi for 30 minutes after holding the RESET pinhole on the duck's face for five seconds.

## What is and is not tested

Covered by `npm test` (200 tests, about two minutes):

- The simulator, the walking networks, moves, practice, galleries and the whole server, including the lock on other devices.
- The robot link against the practice duck, which speaks `robotd`'s wire format.
- The encrypted Wi-Fi lane against **Pollen's own Rust implementation** (their `duck-auth` crate, both directions, 1 MiB each way, wrong keys refused). This needs the small harness in `tests/harness/duck-link` (`npm run build-harness`, with Rust installed); without it those five tests are skipped.
- Flash now against a pretend duck with a real SSH server, including failure and rollback.
- The trainer: install, a five-round run and an export, through the app, on an Apple M1.
- Getting networks from Hugging Face, against a stand-in for the site: search, every question the app asks, the refusals, the hand-off to the file servers, and that no token or cookie is ever sent. The try-outs for tricks, poses, gaits on feet and on wheels, sitting down and the bow each run in the simulator, and a held pose travels to the practice duck with its numbers. Networks with a memory have tests of their own.

The Hugging Face box was also run by hand against the real site, once, on 24 December 2026: a few tricks, gaits on feet and on wheels, a pose held two ways, networks with a memory, a repo with ten files, a Space, and a repo that does not exist. Two of the gaits, one of them with a memory, then went to the practice duck and walked it at the speeds their try-outs had measured. That is a spot check, not a test that runs again.

Not tested, because it needs things I do not have yet:

- **Anything on a physical Microduck.** The installer makes assumptions it can only check on the robot: that `/var/lib/robot` allows programs to run, that the duck's Linux has the few tools the installer uses, and that a program built by Bun for 64-bit ARM Linux starts there. *Check the duck* looks at each of these before anything is changed.
- **Live driving of a stock duck from a browser.** The pieces for the stock duck's WebRTC channel are written and tested against a stand-in, and are not wired to the sticks.
- **Networks from Hugging Face on a real duck.** Each one is tried in the simulator and nowhere else. Most of their authors say the same of their own.
- **A real training run.** Only the five-round pipeline test has run. Networks trained from this clone of the trainer take 65 numbers in and give 15 out, where the official set is 61 and 14, so check a new network in the simulator before it goes near a duck.
- **Claude**, end to end: written to the SDK's documentation, not run, since no credentials were on the machine it was built on.

Known rough edges in the simulator: the duck walks at about half the speed it is asked for, half-pushed sticks do not start it walking, and straight lines drift a little sideways. Practice exists partly because of that last one.

## How it works

```
 phone / browser ──WebSocket──▶  server (Node)  ──▶  the stage
   thin 3D viewer                  moves, AI,         ├─ simulator: MuJoCo + the duck's ONNX policies at 50 Hz
   and controls                    practice, RL       ├─ practice duck: the same, behind robotd's protocol
                                                      └─ real duck: robotd's socket, or the Wi-Fi lane
```

- **The physics runs on the server**, not in the browser, so a phone is only a viewer and a remote, and every screen sees the same duck.
- **Moves are choreography**: timed commands (walk, turn, look, lean, a trick, a sound). **Skills are networks**: ONNX policies that drive the fifteen motors directly.
- **One driver interface** (`shared/link/driver.ts`) with two implementations, the simulator and `robotd`. The app on the duck is this same server started with `--onboard`, compiled to one program, without the simulator.
- **The server is on your network**, so it is locked: other devices need the code, requests from other sites are refused, and a Claude key can only be set locally.

| Folder | What is in it |
| --- | --- |
| `server/` | The server: the stage, practice coach, AI, trainer, robot link, Flash now |
| `shared/` | What server and duck share: moves, the simulator, the policy runtime, robot facts |
| `src/` | The screens (Svelte 5, three.js) |
| `scripts/` | Asset fetching, the on-duck build, the stand-in ducks, the demo recorder |
| `tests/` | The tests, and the stand-ins they use |
| `docs/` | The project page, and [how the duck's own software works](docs/stock-software.md) |

## Working on it

```sh
npm test             # everything (about two minutes)
npm run build-harness # once, with Rust: lets the tests talk to Pollen's own link code
npm run typecheck    # the screens
npx tsc --noEmit     # the rest
./start.sh --dev     # live rebuilds
node scripts/demo.ts # film the demo and take the screenshots (needs Chrome and ffmpeg)
```

The demo is filmed from the running app by a script that moves a pointer and clicks: nothing in it is mocked up. Where it skips a wait or plays faster, the caption says so.

## Credits

The Microduck, its model, its walking networks, its trainer and its on-board software are the work of [Pollen Robotics](https://www.pollen-robotics.com). This project is not affiliated with them. See [NOTICE.md](NOTICE.md) for what comes from where and under which terms; the robot's 3D model in particular is CC BY-NC-SA 4.0, which is why it is downloaded at install time and not stored here. The pictures and the film in `docs/media` show that model and are shared under the same licence.

No licence has been chosen yet for this project's own code, so for now all rights are reserved. The parts that come from Pollen Robotics keep their own terms.
