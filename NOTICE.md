# What comes from where

micro-penguin-duck is an independent project. It is not made, endorsed or supported by Pollen Robotics.

## This project's own code

No licence has been chosen for this project's own code yet, so the usual rule applies: all rights reserved. That may change; until it does, this notice grants nothing beyond what the licences below already give you for the parts they cover.

## Pollen Robotics

The Microduck, and everything this app knows about it, is Pollen Robotics' work.

**Code, Apache License 2.0, copyright 2026 Pollen Robotics.** The licence text is in [third_party/POLLEN-APACHE-2.0.txt](third_party/POLLEN-APACHE-2.0.txt). Two repositories were read to write this app, and parts of it follow them closely:

- [microduck_rl](https://github.com/pollen-robotics/microduck_rl), the trainer. The robot's constants (joint order, standing pose, limits, control rate), the layout of what a policy reads and writes, and the way actions become motor targets in `shared/robot/` and `shared/sim/` are ports of it to TypeScript. The app also runs your own clone of it, unchanged, for training.
- [microduck](https://github.com/pollen-robotics/microduck), the software on the robot. `server/robot/robotd.ts`, `server/robot/practice-robot.ts`, `server/duck/` and `src/lib/stock-webrtc.ts` are new implementations of its wire formats (the JSON-RPC control protocol, the setup code, the encrypted Wi-Fi lane, the signalling), written from its source and documents. `tests/fixtures/duck-link-vectors.json` was produced with its `duck-auth` crate, and `tests/harness/duck-link` links to that crate when you build it. [docs/stock-software.md](docs/stock-software.md) describes that software in this project's own words.

These are adaptations: they run in Node and a browser, not on the robot, and they have not been checked against a physical Microduck.

**The robot's 3D model, CC BY-NC-SA 4.0, copyright Pollen Robotics.** The mesh files are under the [Creative Commons Attribution-NonCommercial-ShareAlike 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) licence (see `LICENSE-MODELS.md` in microduck_rl). They are **not in this repository**. `./install.sh` downloads them from microduck_rl and makes lighter copies for drawing in `public/model/`, which git ignores. Those copies are adaptations under the same licence: if you pass on a copy of this app with the model in it, credit Pollen Robotics, keep it non-commercial, and share it under CC BY-NC-SA 4.0.

The pictures and the video in `docs/media/` show that model, drawn by this app. They are shared under CC BY-NC-SA 4.0 as well: credit Pollen Robotics for the robot, and do not use them commercially.

**The official policies.** The ten networks the duck comes with are downloaded by `./install.sh` from [pollen-robotics/microduck-policies](https://huggingface.co/pollen-robotics/microduck-policies) on Hugging Face (declared Apache-2.0 there), at a pinned revision, each file checked against a SHA-256 kept in `shared/robot/official-policies.ts`. They are **not in this repository** either.

## Networks other people shared

The Brains page can download networks that other people published on Hugging Face. **None of them are in this repository**, and none come with the app: each one is fetched when you ask for it, from its author's own repo, and kept in `data/policies/`, which git ignores.

Each belongs to its author, under the licence that repo states. The app shows that licence on the shelf, and says so when a repo states none, which means you have no permission to pass that network on. Before you share one further, or a recording of what it does, read its page.

## Libraries

Installed by npm, each under its own licence, which travels with the package:

| Library | Licence |
| --- | --- |
| [MuJoCo](https://github.com/google-deepmind/mujoco) (`@mujoco/mujoco`) | Apache-2.0 |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) | MIT |
| [three.js](https://github.com/mrdoob/three.js) | MIT |
| [Svelte](https://github.com/sveltejs/svelte) and [Vite](https://github.com/vitejs/vite) | MIT |
| [ws](https://github.com/websockets/ws), [ssh2](https://github.com/mscdex/ssh2), [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) | MIT |
| [Anthropic SDK](https://github.com/anthropics/anthropic-sdk-typescript) | MIT |
| [meshoptimizer](https://github.com/zeux/meshoptimizer), [Puppeteer](https://github.com/puppeteer/puppeteer) (build and demo tools only) | MIT, Apache-2.0 |

## Typefaces

[Bricolage Grotesque](https://github.com/ateliertriay/bricolage) and [Atkinson Hyperlegible Next](https://www.brailleinstitute.org/freefont/), both under the SIL Open Font License 1.1. The app gets them from npm; the project page keeps a copy of each in `docs/fonts/`, beside the licence.
