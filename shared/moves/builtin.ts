// The moves every gallery starts with. Each one has been played in the
// simulator (tests/moves.test.ts keeps them honest): none of them tips the
// duck over, and each does what its name says.

import { STARTER_GALLERY, type Move, type MoveFootwear, type MoveStep } from "./schema.ts";

function builtin(id: string, name: string, description: string, footwear: MoveFootwear, tags: string[], steps: MoveStep[]): Move {
  return {
    id: `builtin-${id}`,
    name,
    description,
    footwear,
    steps,
    tags,
    gallery: STARTER_GALLERY,
    author: "built-in",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
  };
}

const rest = (seconds: number): MoveStep => ({ seconds });

export const BUILTIN_MOVES: readonly Move[] = [
  builtin("hello", "Hello!", "Looks up, quacks and nods twice.", "feet", ["greeting", "head"], [
    { seconds: 0.6, head: { pitch: 25 }, beak: 1, sound: "greet", note: "look up and quack" },
    { seconds: 0.4, head: { pitch: -15 } },
    { seconds: 0.4, head: { pitch: 20 }, beak: 0.6 },
    { seconds: 0.4, head: { pitch: -15 } },
    rest(0.5),
  ]),
  builtin("look-around", "Look around", "A slow look to the left, then the right, then a curious tilt.", "feet", ["head", "curious"], [
    { seconds: 1.1, head: { yaw: 65 }, note: "left" },
    { seconds: 1.4, head: { yaw: -65 }, note: "right" },
    { seconds: 0.7, head: { tilt: 14, pitch: 10 }, sound: "inquire", note: "hm?" },
    rest(0.5),
  ]),
  builtin("happy-wiggle", "Happy wiggle", "Rocks side to side with a chirp.", "feet", ["dance", "happy"], [
    { seconds: 0.5, body: { lean: 9 }, head: { tilt: -10 }, beak: 0.8, sound: "chirp" },
    { seconds: 0.5, body: { lean: -9 }, head: { tilt: 10 } },
    { seconds: 0.5, body: { lean: 9 }, head: { tilt: -10 }, beak: 0.8 },
    { seconds: 0.5, body: { lean: -9 }, head: { tilt: 10 } },
    { seconds: 0.5, body: { lean: 9 }, head: { tilt: -10 }, beak: 0.8 },
    rest(0.6),
  ]),
  builtin("take-a-bow", "Take a bow", "Bows to the audience and comes back up.", "feet", ["greeting", "show"], [
    { seconds: 1.2, body: { bow: 12, height: -10 }, head: { pitch: -35 }, note: "bow" },
    { seconds: 0.5, head: { pitch: 15 }, beak: 0.7, sound: "coo" },
    rest(0.5),
  ]),
  builtin("spin", "Spin on the spot", "Turns left in place for a few seconds.", "feet", ["turn"], [
    { seconds: 4.5, walk: { turn: 1 }, note: "spin left" },
    rest(0.8),
  ]),
  builtin("walk-square", "Walk a square", "Forward, quarter turn, four times round.", "feet", ["walk", "pattern"], [
    { seconds: 2.5, walk: { forward: 1 } },
    { seconds: 2.1, walk: { turn: 1 } },
    { seconds: 2.5, walk: { forward: 1 } },
    { seconds: 2.1, walk: { turn: 1 } },
    { seconds: 2.5, walk: { forward: 1 } },
    { seconds: 2.1, walk: { turn: 1 } },
    { seconds: 2.5, walk: { forward: 1 } },
    { seconds: 2.1, walk: { turn: 1 } },
    rest(0.8),
  ]),
  builtin("moonwalk", "Moonwalk", "Glides backwards while nodding to the beat.", "feet", ["dance", "walk"], [
    { seconds: 1.0, walk: { forward: -1 }, head: { pitch: -15 } },
    { seconds: 1.0, walk: { forward: -1 }, head: { pitch: 15 } },
    { seconds: 1.0, walk: { forward: -1 }, head: { pitch: -15 } },
    { seconds: 1.0, walk: { forward: -1 }, head: { pitch: 15 } },
    rest(0.8),
  ]),
  builtin("zigzag", "Zigzag", "Cuts forward to the left, then forward to the right.", "feet", ["dance", "walk"], [
    { seconds: 3.0, walk: { forward: 0.8, left: 1 }, head: { yaw: 30 } },
    { seconds: 3.0, walk: { forward: 0.8, left: -1 }, head: { yaw: -30 } },
    rest(0.8),
  ]),
  builtin("figure-s", "S-curve", "Walks a lazy S: an arc to the left, then one to the right.", "feet", ["walk", "pattern"], [
    { seconds: 3.0, walk: { forward: 0.9, turn: 0.5 } },
    { seconds: 3.0, walk: { forward: 0.9, turn: -0.5 } },
    rest(0.8),
  ]),
  builtin("kick-combo", "Kick combo", "Left foot, right foot.", "feet", ["kick", "skill"], [
    { seconds: 0.5, skill: "kick_left" },
    { seconds: 0.5, skill: "kick_right" },
    { seconds: 0.5, head: { pitch: 20 }, beak: 1, sound: "chirp" },
  ]),
  builtin("sit-and-stay", "Sit and stay", "Sits down, looks around, stands back up.", "feet", ["skill", "calm"], [
    { seconds: 0.5, skill: "sit" },
    { seconds: 1.0, head: { yaw: 50 } },
    { seconds: 1.2, head: { yaw: -50 } },
    { seconds: 0.5, skill: "stand" },
  ]),
  builtin("pick-it-up", "Pick it up", "Reaches down to the floor as if picking something up.", "feet", ["skill"], [
    { seconds: 0.5, skill: "ground_pick" },
    { seconds: 0.5, head: { pitch: 15 }, beak: 0.6, sound: "coo" },
  ]),
  builtin("patrol", "Patrol", "Marches out, turns around, marches back.", "feet", ["walk", "pattern"], [
    { seconds: 3.0, walk: { forward: 1 }, head: { yaw: 30 } },
    { seconds: 4.0, walk: { turn: 1 } },
    { seconds: 3.0, walk: { forward: 1 }, head: { yaw: -30 } },
    { seconds: 4.0, walk: { turn: 1 } },
    rest(0.8),
  ]),
  builtin("glide", "Glide", "Pushes off and coasts to a stop.", "wheels", ["wheels", "roll"], [
    { seconds: 3.0, walk: { forward: 1 } },
    rest(2.0),
  ]),
  builtin("pirouette", "Pirouette", "Turns on the spot on its skates.", "wheels", ["wheels", "turn"], [
    { seconds: 6.0, walk: { turn: 1 }, beak: 0.5 },
    rest(1.0),
  ]),
  builtin("slalom", "Slalom", "Weaves left and right on the skates.", "wheels", ["wheels", "roll"], [
    { seconds: 1.2, walk: { forward: 1 } },
    { seconds: 1.6, walk: { forward: 1, turn: 1 } },
    { seconds: 1.6, walk: { forward: 1, turn: -1 } },
    { seconds: 1.6, walk: { forward: 1, turn: 1 } },
    { seconds: 1.6, walk: { forward: 1, turn: -1 } },
    rest(1.0),
  ]),
  builtin("crouch-and-go", "Crouch and go", "Ducks low, pops up and rolls away.", "wheels", ["wheels", "skill"], [
    { seconds: 0.3, skill: "crouch" },
    { seconds: 2.5, walk: { forward: 1 } },
    rest(0.8),
  ]),
];
