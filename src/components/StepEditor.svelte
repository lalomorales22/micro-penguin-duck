<script lang="ts">
  // One step of a move: how long, where the sticks are, where the head points.
  import type { StepReport } from "../../shared/moves/rollout.ts";
  import type { MoveStep } from "../../shared/moves/schema.ts";
  import { link } from "../lib/link.svelte.ts";
  import { seconds } from "../lib/track.ts";
  import { SKILL_LABEL, SOUND_LABEL, stepSentence } from "../lib/words.ts";
  import Icon from "./Icon.svelte";
  import Slide from "./Slide.svelte";

  let {
    step = $bindable(),
    index,
    count,
    wheels,
    feetOnly,
    result,
    open,
    ontoggle,
    onshift,
    oncopy,
    onremove,
    onchange,
  }: {
    step: MoveStep;
    index: number;
    count: number;
    /** The move is for a duck on wheels: no head, no body, no sidestep. */
    wheels: boolean;
    /** The move is for feet only (so sitting and picking are available). */
    feetOnly: boolean;
    result?: StepReport;
    open: boolean;
    ontoggle: () => void;
    onshift: (by: number) => void;
    oncopy: () => void;
    onremove: () => void;
    onchange: () => void;
  } = $props();

  type Group = "walk" | "head" | "body";

  const get = (group: Group, key: string): number => (step[group] as Record<string, number> | undefined)?.[key] ?? 0;

  function set(group: Group, key: string, value: number): void {
    const next = { ...(step[group] as Record<string, number> | undefined) };
    if (value === 0) delete next[key];
    else next[key] = value;
    if (Object.keys(next).length) (step as unknown as Record<string, unknown>)[group] = next;
    else delete step[group];
    // A duck cannot lean on purpose while its legs are busy walking.
    if (group === "walk" && step.walk) delete step.body;
    onchange();
  }

  const tricks = $derived(
    (link.boot?.skills ?? []).filter((s) => (wheels ? s.modes.includes("roller") : feetOnly ? s.modes.includes("walk") : s.modes.includes("walk") && s.modes.includes("roller"))),
  );

  function setTrick(name: string): void {
    if (name) {
      step.skill = name;
      delete step.walk;
      delete step.body;
      step.seconds = Math.min(step.seconds, 0.3);
    } else {
      delete step.skill;
      step.seconds = Math.max(step.seconds, 1);
    }
    onchange();
  }

  /** Stick positions read better as fractions than as decimals. */
  const stick = (size: number): string => (size >= 1 ? "full" : size >= 0.75 ? "¾" : size >= 0.5 ? "half" : "¼");
  const beakWord = (size: number): string => (size >= 1 ? "wide open" : size >= 0.75 ? "¾ open" : size >= 0.5 ? "half open" : "a little");

  // Sections stay as the person left them, whatever the sliders do meanwhile.
  let showHead = $state(!!step.head);
  let showBody = $state(!!step.body);
  let showVoice = $state(!!step.beak || !!step.sound);

  const headSays = $derived.by(() => {
    const h = step.head;
    if (!h) return "";
    const parts: string[] = [];
    if (h.yaw) parts.push(`${h.yaw > 0 ? "left" : "right"} ${Math.abs(h.yaw)}°`);
    if (h.pitch) parts.push(`${h.pitch > 0 ? "up" : "down"} ${Math.abs(h.pitch)}°`);
    if (h.tilt) parts.push(`tilted ${Math.abs(h.tilt)}°`);
    if (h.neck) parts.push(`neck ${h.neck > 0 ? "out" : "back"}`);
    return parts.join(", ");
  });
  const bodySays = $derived.by(() => {
    const b = step.body;
    if (!b) return "";
    const parts: string[] = [];
    if (b.lean) parts.push(`leaning ${b.lean > 0 ? "right" : "left"} ${Math.abs(b.lean)}°`);
    if (b.bow) parts.push(b.bow > 0 ? `bowing ${b.bow}°` : `leaning back ${-b.bow}°`);
    return parts.join(", ");
  });
  const voiceSays = $derived([step.beak ? `beak ${beakWord(step.beak)}` : "", step.sound ? `says “${SOUND_LABEL[step.sound] ?? step.sound}”` : ""].filter(Boolean).join(", "));

  const measured = $derived.by(() => {
    if (!result) return "";
    const parts: string[] = [];
    const f = Math.round(result.forward * 100), l = Math.round(result.left * 100), t = Math.round(result.turned);
    if (Math.abs(f) >= 2) parts.push(`${Math.abs(f)} cm ${f > 0 ? "ahead" : "back"}`);
    if (Math.abs(l) >= 2) parts.push(`${Math.abs(l)} cm ${l > 0 ? "left" : "right"}`);
    if (Math.abs(t) >= 5) parts.push(`${Math.abs(t)}° ${t > 0 ? "left" : "right"}`);
    return parts.join(", ");
  });
</script>

<li class="step" class:open>
  <button class="head" onclick={ontoggle} aria-expanded={open}>
    <span class="n num">{index + 1}</span>
    <span class="say">{stepSentence(step)}{#if measured}<span class="got num">{measured}</span>{/if}</span>
    <span class="len num">{step.skill ? (step.seconds > 0 ? `+${seconds(step.seconds)}` : "") : seconds(step.seconds)}</span>
    <Icon name={open ? "up" : "down"} size={18} />
  </button>

  {#if open}
    <div class="body">
      <Slide
        label={step.skill ? "Then wait" : "For"}
        min={step.skill ? 0 : 0.1}
        max={step.skill ? 5 : 10}
        step={0.1}
        unit=" s"
        value={step.seconds}
        onchange={(v) => {
          step.seconds = v;
          onchange();
        }}
      />

      {#if tricks.length}
        <label class="pick">
          <span>Trick</span>
          <select class="field" value={step.skill ?? ""} onchange={(e) => setTrick(e.currentTarget.value)}>
            <option value="">No trick</option>
            {#each tricks as trick (trick.name)}<option value={trick.name}>{SKILL_LABEL[trick.name] ?? trick.label}</option>{/each}
            {#if step.skill && !tricks.some((t) => t.name === step.skill)}<option value={step.skill}>{step.skill.replaceAll("_", " ")}</option>{/if}
          </select>
        </label>
      {/if}

      {#if !step.skill}
        <fieldset>
          <legend>{wheels ? "Wheels" : "Legs"}</legend>
          <Slide label={wheels ? "Roll" : "Walk"} min={-1} max={1} step={0.25} left="back" right="ahead" format={stick} value={get("walk", "forward")} onchange={(v) => set("walk", "forward", v)} />
          <Slide label="Turn" min={-1} max={1} step={0.25} left="right" right="left" format={stick} value={get("walk", "turn")} onchange={(v) => set("walk", "turn", v)} />
          {#if !wheels}
            <Slide label="Sidestep" min={-1} max={1} step={0.25} left="right" right="left" format={stick} value={get("walk", "left")} onchange={(v) => set("walk", "left", v)} />
          {/if}
          {#if !wheels && step.walk && Math.max(Math.abs(step.walk.forward ?? 0), Math.abs(step.walk.left ?? 0), Math.abs(step.walk.turn ?? 0)) < 0.75}
            <p class="small quiet">Below three quarters the duck often will not start walking from a standstill.</p>
          {/if}
        </fieldset>
      {/if}

      {#if !wheels}
        <details bind:open={showHead}>
          <summary>Head<span class="says">{headSays || "straight ahead"}</span></summary>
          <Slide label="Look" min={-150} max={150} step={5} unit="°" left="right" right="left" value={get("head", "yaw")} onchange={(v) => set("head", "yaw", v)} />
          <Slide label="Up and down" min={-60} max={60} step={5} unit="°" left="down" right="up" value={get("head", "pitch")} onchange={(v) => set("head", "pitch", v)} />
          <Slide label="Tilt" min={-17} max={17} step={1} unit="°" left="left" right="right" value={get("head", "tilt")} onchange={(v) => set("head", "tilt", v)} />
          <Slide label="Neck" min={-60} max={60} step={5} unit="°" left="back" right="out" value={get("head", "neck")} onchange={(v) => set("head", "neck", v)} />
        </details>
        {#if !step.skill && !step.walk}
          <details bind:open={showBody}>
            <summary>Body<span class="says">{bodySays || "upright"}</span></summary>
            <Slide label="Lean" min={-12} max={12} step={1} unit="°" left="left" right="right" value={get("body", "lean")} onchange={(v) => set("body", "lean", v)} />
            <Slide label="Bow" min={-12} max={12} step={1} unit="°" left="back" right="forward" value={get("body", "bow")} onchange={(v) => set("body", "bow", v)} />
          </details>
        {/if}
      {:else}
        <p class="small quiet">On wheels the head and body stay still — moving them can tip the duck over.</p>
      {/if}

      <details bind:open={showVoice}>
        <summary>Beak and voice<span class="says">{voiceSays || "quiet"}</span></summary>
        <Slide
          label="Beak"
          min={0}
          max={1}
          step={0.25}
          format={beakWord}
          value={step.beak ?? 0}
          onchange={(v) => {
            if (v > 0) step.beak = v;
            else delete step.beak;
            onchange();
          }}
        />
        <label class="pick">
          <span>Sound</span>
          <select
            class="field"
            value={step.sound ?? ""}
            onchange={(e) => {
              const tag = e.currentTarget.value;
              if (tag) {
                step.sound = tag;
                link.send("sound", { tag });
              } else delete step.sound;
              onchange();
            }}
          >
            <option value="">No sound</option>
            {#each link.boot?.sounds ?? [] as tag (tag)}<option value={tag}>{SOUND_LABEL[tag] ?? tag}</option>{/each}
          </select>
        </label>
      </details>

      <div class="line tools">
        <button class="btn small" disabled={index === 0} onclick={() => onshift(-1)}><Icon name="up" size={16} />Up</button>
        <button class="btn small" disabled={index === count - 1} onclick={() => onshift(1)}><Icon name="down" size={16} />Down</button>
        <button class="btn small" onclick={oncopy}><Icon name="copy" size={16} />Copy</button>
        <button class="btn small bare del" disabled={count === 1} onclick={onremove}><Icon name="trash" size={16} />Remove</button>
      </div>
    </div>
  {/if}
</li>

<style>
  .step { background: var(--snow); border-radius: 14px; list-style: none; }
  .step.open { box-shadow: 0 0 0 2px var(--sea); }
  .head { width: 100%; display: grid; grid-template-columns: 22px 1fr auto 18px; align-items: center; gap: 10px; padding: 11px 12px; text-align: left; min-height: 48px; }
  .n { color: var(--ink-3); text-align: right; font-size: 14px; }
  .say { font-size: 15px; line-height: 1.3; }
  .got { display: block; font-size: 13px; color: var(--sea-deep); }
  .len { color: var(--ink-2); font-size: 14px; white-space: nowrap; }
  .body { display: grid; gap: 10px; padding: 2px 12px 12px; }
  fieldset { border: 0; margin: 0; padding: 8px 0 0; border-top: 1px solid var(--ice-2); display: grid; gap: 2px; min-width: 0; }
  legend { padding: 0; font-family: var(--display); font-weight: 650; font-size: 13.5px; color: var(--ink-2); float: left; width: 100%; margin-bottom: 2px; }
  details { border-top: 1px solid var(--ice-2); padding-top: 2px; }
  details[open] { padding-bottom: 4px; }
  summary { display: flex; align-items: center; gap: 10px; min-height: 40px; cursor: pointer; list-style: none; font-family: var(--display); font-weight: 650; font-size: 13.5px; color: var(--ink-2); }
  summary::-webkit-details-marker { display: none; }
  summary::after { content: ""; width: 7px; height: 7px; border-right: 1.8px solid var(--ink-3); border-bottom: 1.8px solid var(--ink-3); transform: rotate(45deg); margin-left: auto; align-self: center; }
  details[open] summary::after { transform: rotate(-135deg); }
  .says { font-family: var(--text); font-weight: 400; font-size: 13.5px; color: var(--ink-3); }
  .pick { display: grid; grid-template-columns: 92px 1fr; align-items: center; gap: 10px; font-size: 14.5px; color: var(--ink-2); }
  .pick select { min-height: 40px; padding-top: 6px; padding-bottom: 6px; }
  .tools { gap: 6px; padding-top: 4px; }
  .del { color: var(--krill-deep); margin-left: auto; }
</style>
