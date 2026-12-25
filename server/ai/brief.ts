// What a language model is told so that it can write moves, and the shape its
// answer must have. The same brief goes to a small local model and to Claude,
// so it is flat, literal and full of measured numbers rather than adjectives.
import type { Footwear } from "../../shared/robot/spec.ts";
import { SOUNDS } from "../../shared/link/driver.ts";
import type { MoveReport } from "../../shared/moves/rollout.ts";
import { LIMITS, STOCK_SKILLS, type Move, type MoveStep } from "../../shared/moves/schema.ts";

const skillsFor = (footwear: Footwear): string[] =>
  STOCK_SKILLS.filter((s) => s.modes.includes(footwear === "wheels" ? "roller" : "walk")).map((s) => s.name);

/**
 * One step, flat: every field is always present, and 0 or "" means "leave it
 * alone". Small models fill a fixed form far more reliably than optional
 * nested objects.
 */
export function draftSchema(footwear: Footwear) {
  const number = { type: "number" } as const;
  return {
    type: "object",
    properties: {
      name: { type: "string", description: "A short, friendly name for the move (2-4 words)." },
      description: { type: "string", description: "One sentence saying what the duck does." },
      say: { type: "string", description: "One or two plain sentences to the person: what you made, and anything it cannot quite do." },
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            seconds: number,
            forward: number,
            left: number,
            turn: number,
            head_yaw: number,
            head_pitch: number,
            head_tilt: number,
            neck: number,
            lean: number,
            bow: number,
            height: number,
            beak: number,
            skill: { type: "string", enum: ["", ...skillsFor(footwear)] },
            sound: { type: "string", enum: ["", ...SOUNDS] },
            note: { type: "string" },
          },
          required: ["seconds", "forward", "left", "turn", "head_yaw", "head_pitch", "head_tilt", "neck", "lean", "bow", "height", "beak", "skill", "sound", "note"],
          additionalProperties: false,
        },
      },
    },
    required: ["name", "description", "say", "steps"],
    additionalProperties: false,
  } as const;
}

export interface Draft {
  name: string;
  description: string;
  say: string;
  steps: Record<string, unknown>[];
}

const n = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) ? x : 0);

const SMALL_WORDS = new Set(["a", "an", "the", "and", "then", "to", "of", "in", "on", "it", "its", "with", "for", "little", "bit", "please", "make", "do", "duck"]);

/** A title for a move whose model gave none worth keeping: the first few telling words of the request. */
export function titleFrom(prompt: string): string {
  const words = (prompt.toLowerCase().match(/[a-z0-9']+/g) ?? []).filter((w) => !SMALL_WORDS.has(w)).slice(0, 3);
  const title = words.join(" ");
  return title ? title[0].toUpperCase() + title.slice(1) : "New move";
}

/**
 * Small models tend to echo the request as the name and to put a sound on
 * every step because the form has a slot for one. Both are tidied here, so
 * the person gets a move they can read and a duck that does not chirp nonstop.
 */
export function tidyDraft(draft: Draft, prompt: string): Draft {
  const asked = prompt.trim().toLowerCase();
  const given = String(draft.name ?? "").trim();
  const echo = given.length > 30 || (given.length > 12 && asked.startsWith(given.toLowerCase().replace(/[.!…]+$/, "")));
  const name = !given || echo ? titleFrom(prompt) : given;
  let last = "";
  const steps = (Array.isArray(draft.steps) ? draft.steps : []).map((step) => {
    const sound = typeof step.sound === "string" ? step.sound : "";
    const repeat = sound !== "" && sound === last;
    last = sound;
    return repeat ? { ...step, sound: "" } : step;
  });
  return { ...draft, name, steps };
}

/** Turn the model's flat form into a move (still to be sanitized). */
export function draftToMove(draft: Draft, footwear: Footwear): Record<string, unknown> {
  const steps = (Array.isArray(draft.steps) ? draft.steps : []).map((s) => {
    const step: Record<string, unknown> = { seconds: n(s.seconds) };
    const skill = typeof s.skill === "string" ? s.skill : "";
    if (skill) step.skill = skill;
    else step.walk = { forward: n(s.forward), left: n(s.left), turn: n(s.turn) };
    step.head = { yaw: n(s.head_yaw), pitch: n(s.head_pitch), tilt: n(s.head_tilt), neck: n(s.neck) };
    step.body = { lean: n(s.lean), bow: n(s.bow), height: n(s.height) };
    step.beak = n(s.beak);
    if (typeof s.sound === "string" && s.sound) step.sound = s.sound;
    if (typeof s.note === "string" && s.note) step.note = s.note;
    return step;
  });
  return { name: draft.name, description: draft.description, footwear, steps, author: "ai", tags: ["ai"] };
}

/** A move back in the flat form, to show the model what it (or a person) wrote. */
export function moveToDraftSteps(steps: readonly MoveStep[]): Record<string, unknown>[] {
  return steps.map((s) => ({
    seconds: s.seconds,
    forward: s.walk?.forward ?? 0, left: s.walk?.left ?? 0, turn: s.walk?.turn ?? 0,
    head_yaw: s.head?.yaw ?? 0, head_pitch: s.head?.pitch ?? 0, head_tilt: s.head?.tilt ?? 0, neck: s.head?.neck ?? 0,
    lean: s.body?.lean ?? 0, bow: s.body?.bow ?? 0, height: s.body?.height ?? 0,
    beak: s.beak ?? 0, skill: s.skill ?? "", sound: s.sound ?? "", note: s.note ?? "",
  }));
}

export function brief(footwear: Footwear): string {
  const onWheels = footwear === "wheels";
  const common = `You choreograph moves for a Microduck: a 25 cm tall, 0.8 kg two-legged robot duck with a head, a neck and a beak. A trained neural network keeps it balanced and turns "stick" commands into steps, so you never set joint angles. You write a move: a list of steps played one after another. A person reads your move and watches it in a physics simulator before the real robot tries it, so write what you want the duck to do, truthfully and simply.

Every step has all of these fields. Use 0 (or "" for text) for anything the step leaves alone.

- seconds: how long the step lasts, ${LIMITS.seconds[0]} to ${LIMITS.seconds[1]}.
- forward, left, turn: the walking sticks, each from -1 to 1. forward 1 is full speed ahead and -1 is backwards. turn 1 spins left (counter-clockwise), -1 spins right. left 1 sidesteps left, -1 right.
- head_yaw, head_pitch, head_tilt, neck: the head, in degrees.
- lean, bow, height: the body.
- beak: 0 closed, 1 wide open.
- skill: one of the duck's built-in tricks, or "".
- sound: one of ${SOUNDS.map((s) => `"${s}"`).join(", ")}, or "". It plays as the step starts.
- note: two to five words for the person reading the move.`;

  const walking = onWheels
    ? `This duck is on its roller skates (the wheels accessory).

Measured on skates:
- forward 1 for 3 seconds rolls about 20 cm and then coasts a little further. Anything under 0.75 does not get it rolling: use 1 or -1.
- forward -1 for 5 seconds rolls back about 30 cm.
- turn 1 or -1 for 3 seconds swings it round about 85 degrees. Turn on the spot, or while rolling forward for a curve.
- It cannot sidestep: always leave left at 0.
- Leave head_yaw, head_pitch, head_tilt, neck, lean, bow and height at 0: on skates a head or body movement can tip the duck over, so the robot ignores them. Use the beak, sounds, rolling, turning and the skills for expression.
- Skills on skates: "kick_left", "kick_right" (a quick kick with one foot) and "crouch" (crouches low and rises again, about 3 seconds).`
    : `This duck is on its feet.

Measured on its feet:
- The duck needs a firm push to start walking. Use forward 1 or -1 (never under 0.75) and turn 1 or -1. Gentle sticks do nothing.
- forward 1 for 2.5 seconds walks about 40 cm. It takes half a second to get going, then covers roughly 17 cm a second. forward -1 for 4 seconds walks back about 45 cm.
- turn 1 for 2.1 seconds turns about 90 degrees left; 4 seconds is a half turn; 8 seconds a full spin. turn -1 does the same to the right.
- For a curve, hold forward 1 together with turn between 0.5 and 1.
- Sidestepping alone (left only) is slow and unreliable: combine it with forward, for example forward 0.8 with left 1 walks diagonally.
- Head: head_yaw up to ${LIMITS.head.yaw} looks left (negative looks right); head_pitch up to ${LIMITS.head.pitch} looks up (negative looks down); head_tilt up to ${LIMITS.head.tilt} tips the head toward the right shoulder (negative toward the left); neck up to ${LIMITS.head.neck} stretches it forward. The head takes about half a second to arrive, so hold each pose at least 0.5 seconds. A head pose stays only for the step that sets it: repeat the values in the next step to keep it. The head can move while the duck walks.
- Body, only while standing still (a step whose sticks are all 0 and that has no skill): lean up to ${LIMITS.body.lean} degrees leans right (negative left); bow up to ${LIMITS.body.bow} degrees bows forward (negative leans back); height from ${LIMITS.body.height[0]} to ${LIMITS.body.height[1]} millimetres.
- Skills: "sit" (sits down and stays seated), "stand" (stands up again; only after a sit), "kick_left", "kick_right" (a quick kick), "ground_pick" (bows right down to the floor and comes back up).
- While seated the duck cannot walk, kick or pick: the only things that work are the head, the beak, sounds and "stand". Always "stand" before the move ends.`;

  const example = onWheels
    ? `Example. Asked for "roll forward, spin around and kick", a good answer has these steps (fields not shown are 0 or ""):
1. seconds 3, forward 1, note "roll forward"
2. seconds 6, turn 1, note "spin around"
3. seconds 0.3, skill "kick_left", sound "chirp", note "kick"
4. seconds 0.5, note "stand still"
with name "Spin and kick".`
    : `Example. Asked for "walk forward, turn around and take a bow", a good answer has these steps (fields not shown are 0 or ""):
1. seconds 2.5, forward 1, note "walk forward"
2. seconds 4, turn 1, note "half turn"
3. seconds 1.2, bow 12, head_pitch -20, note "bow down"
4. seconds 0.6, beak 1, sound "greet", note "say thanks"
5. seconds 0.5, note "stand still"
with name "Walk and bow". Notice the turn takes 4 whole seconds, the bow uses the full 12 degrees, and only one step has a sound.`;

  return `${common}

${walking}

${example}

How steps with a skill work: the skill runs until it finishes on its own (1 to 4 seconds), then the step waits for its seconds. Leave the sticks at 0 in a skill step.

Rules:
- At most ${LIMITS.steps} steps and ${LIMITS.totalSeconds} seconds in total. Most good moves are 3 to 12 steps.
- Finish with the duck standing still: end with a step of about 0.5 seconds where everything is 0.
- Give the duck some character when it fits: a glance, a head tilt, a beak, a sound. One or two sounds in a whole move is plenty.
- "name" is a short title of your own (2 to 4 words), never the request repeated.
- If the request asks for something this duck cannot do (jump, fly, climb stairs, pick things up with hands), make the closest thing it can do and say so in "say".

Answer with the move only, in the JSON form you were given.`;
}

export function request(prompt: string, footwear: Footwear, base?: Move): string {
  const header = `The duck is on its ${footwear === "wheels" ? "roller skates" : "feet"}.`;
  if (base) {
    return `${header}

Here is a move called "${base.name}":
${JSON.stringify(moveToDraftSteps(base.steps))}

Change it like this: ${prompt}

Answer with the whole changed move.`;
  }
  return `${header}

Make this move: ${prompt}`;
}

const cm = (metres: number): string => `${Math.round(metres * 100)} cm`;

/** What the simulator measured, in words a model can act on. */
export function reportForModel(move: Move, report: MoveReport): string {
  const lines = move.steps.map((step, i) => {
    const done = report.steps[i];
    const asked = step.skill
      ? `skill ${step.skill}`
      : step.walk
        ? `sticks forward ${step.walk.forward ?? 0}, left ${step.walk.left ?? 0}, turn ${step.walk.turn ?? 0} for ${step.seconds} s`
        : `standing for ${step.seconds} s`;
    if (!done) return `Step ${i + 1} (${asked}): not reached.`;
    return `Step ${i + 1} (${asked}): took ${done.seconds} s, went ${cm(done.forward)} forward and ${cm(done.left)} to its left, turned ${Math.round(done.turned)} degrees.`;
  });
  const end = `Overall: ${report.seconds} s; it ended ${cm(report.end.forward)} ahead of and ${cm(report.end.left)} to the left of where it started, having turned ${Math.round(report.end.turned)} degrees in total.`;
  const trouble = [
    report.fell ? "The duck FELL OVER during the move. Make it gentler: shorter or slower changes, no body lean while moving." : "",
    ...report.warnings,
  ].filter(Boolean);
  return `I played your move in the physics simulator. Positive turns are to the left.

${lines.join("\n")}
${end}
${trouble.length ? `\nProblems:\n- ${trouble.join("\n- ")}\n` : ""}
If that is not what was asked for, fix the move (change the seconds or the sticks; remember the measured speeds) and answer with the whole corrected move. If it already does what was asked, answer with the same move again.`;
}
