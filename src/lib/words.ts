// How the app says things: the duck's status in a few words, a step as a sentence.
import type { StageState } from "../../server/stage.ts";
import type { MoveStep } from "../../shared/moves/schema.ts";
import type { IconName } from "./icons.ts";

export function statusOf(state: StageState | null): { text: string; tone: "ok" | "busy" | "off" | "bad" } {
  if (!state || state.loading) return { text: "Getting ready", tone: "busy" };
  if (state.limp) return { text: "Asleep", tone: "off" };
  if (!state.awake) return { text: "Stopped", tone: "off" };
  if (state.parked) return { text: "Needs a hand", tone: "bad" };
  if (state.fallen) return { text: "Fell over, getting up", tone: "bad" };
  if (state.doing === "homing") return { text: "Waking up", tone: "busy" };
  if (state.doing === "limp_fall" || state.doing === "limp_pose") return { text: "Getting up", tone: "busy" };
  if (state.playing) return { text: `Playing ${state.playing.name}`, tone: "busy" };
  if (state.recording) return { text: "Recording", tone: "busy" };
  if (state.seat === "seated") return { text: "Sitting", tone: "ok" };
  if (state.seat === "sitting_down") return { text: "Sitting down", tone: "busy" };
  if (state.seat === "rising") return { text: "Standing up", tone: "busy" };
  if (state.busy) return { text: SKILL_DOING[state.doing] ?? "Busy", tone: "busy" };
  if (state.speed > 0.04) return { text: state.footwear === "wheels" ? "Rolling" : "Walking", tone: "ok" };
  return { text: "Ready", tone: "ok" };
}

const SKILL_DOING: Record<string, string> = {
  kick_left: "Kicking", kick_right: "Kicking", ground_pick: "Picking", crouch: "Crouching", roller_crouch: "Crouching",
};

export const SKILL_ICON: Record<string, IconName> = {
  sit: "sit", stand: "up", kick_left: "kick", kick_right: "kick", ground_pick: "pick", crouch: "crouch",
};

export const SOUND_LABEL: Record<string, string> = { chirp: "Chirp", greet: "Hello", inquire: "Hm?", coo: "Coo", alarm: "Alarm" };

export const SKILL_LABEL: Record<string, string> = {
  sit: "Sit", stand: "Stand up", kick_left: "Kick left", kick_right: "Kick right", ground_pick: "Pick", crouch: "Crouch",
};

const pct = (v: number): string => (Math.abs(v) >= 0.95 ? "" : Math.abs(v) >= 0.7 ? " briskly" : " gently");

/** One step, as a person would say it. */
export function stepSentence(step: MoveStep): string {
  const parts: string[] = [];
  if (step.skill) parts.push(SKILL_LABEL[step.skill] ?? step.skill.replaceAll("_", " "));
  const w = step.walk;
  if (w) {
    const f = w.forward ?? 0, l = w.left ?? 0, t = w.turn ?? 0;
    const bits: string[] = [];
    if (f) bits.push(`${f > 0 ? "forward" : "backward"}${pct(f)}`);
    if (l) bits.push(`sidestep ${l > 0 ? "left" : "right"}`);
    if (t) bits.push(f || l ? `curving ${t > 0 ? "left" : "right"}` : `turn ${t > 0 ? "left" : "right"}${pct(t)}`);
    if (bits.length) parts.push(f || l ? `Go ${bits.join(", ")}` : bits.join(", ").replace(/^t/, "T"));
  }
  const h = step.head;
  if (h) {
    const bits: string[] = [];
    if (h.yaw) bits.push(`${h.yaw > 0 ? "left" : "right"} ${Math.abs(h.yaw)}°`);
    if (h.pitch) bits.push(`${h.pitch > 0 ? "up" : "down"} ${Math.abs(h.pitch)}°`);
    if (bits.length) parts.push(`${parts.length ? "look" : "Look"} ${bits.join(" and ")}`);
    if (h.tilt) parts.push(`${parts.length ? "tilt" : "Tilt"} head ${h.tilt > 0 ? "right" : "left"}`);
    if (h.neck) parts.push(`${parts.length ? "neck" : "Neck"} ${h.neck > 0 ? "forward" : "back"}`);
  }
  const b = step.body;
  if (b) {
    if (b.lean) parts.push(`${parts.length ? "lean" : "Lean"} ${b.lean > 0 ? "right" : "left"}`);
    if (b.bow) parts.push(`${parts.length ? (b.bow > 0 ? "bow" : "lean back") : b.bow > 0 ? "Bow" : "Lean back"}`);
    if (b.height) parts.push(`${parts.length ? "" : "Body "}${b.height > 0 ? "up" : "down"} ${Math.abs(b.height)} mm`.trim());
  }
  if (step.beak) parts.push(`${parts.length ? "beak" : "Beak"} ${step.beak >= 0.75 ? "wide open" : "open"}`);
  if (step.sound) parts.push(`${parts.length ? "say" : "Say"} “${SOUND_LABEL[step.sound] ?? step.sound}”`);
  if (parts.length === 0) return "Stand still";
  return parts.join(", ");
}
