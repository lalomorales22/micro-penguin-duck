<script lang="ts">
  // The remote. Left stick walks, right stick looks around, the buttons are
  // the duck's tricks. Works with thumbs on a phone and with keys on a laptop.
  import { onMount } from "svelte";
  import Ask from "../components/Ask.svelte";
  import Icon from "../components/Icon.svelte";
  import Stick from "../components/Stick.svelte";
  import { link } from "../lib/link.svelte.ts";
  import { unlockAudio } from "../lib/sounds.ts";
  import { ui } from "../lib/ui.svelte.ts";
  import { SKILL_ICON, SKILL_LABEL, SOUND_LABEL } from "../lib/words.ts";

  const live = $derived(link.state);
  const wheels = $derived(live?.footwear === "wheels");
  const mode = $derived(wheels ? "roller" : "walk");
  const skills = $derived((link.boot?.skills ?? []).filter((s) => s.modes.includes(mode) && s.name !== "sit" && s.name !== "stand"));
  /** Skills the duck on stage has that the app has no button of its own for: your brains, mostly. */
  const stock = $derived(new Set((link.boot?.skills ?? []).map((s) => s.name)));
  const own = $derived((live?.skills ?? []).filter((name) => !stock.has(name)));
  const said = (name: string): string => name.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());
  const seated = $derived(live?.seat === "seated" || live?.seat === "sitting_down");
  const recording = $derived(live?.recording ?? null);

  let walk = $state({ x: 0, y: 0 });
  let look = $state({ x: 0, y: 0 });
  let strafe = $state(0);
  let pose = $state(false);
  let lean = $state({ lean: 0, bow: 0, height: 0 });
  let tilt = $state(0);
  const keys = new Set<string>();
  let keyWalk = $state({ f: 0, t: 0, l: 0 });
  let idleTicks = 0;

  // Sticks are sent twenty times a second while they are off-centre; the duck
  // stops by itself half a second after the last message, whatever happens here.
  onMount(() => {
    const timer = setInterval(() => {
      const f = Math.max(-1, Math.min(1, walk.y + keyWalk.f));
      const t = Math.max(-1, Math.min(1, -walk.x + keyWalk.t));
      const l = Math.max(-1, Math.min(1, strafe + keyWalk.l));
      if (f || t || l) {
        idleTicks = 0;
        link.send("drive", { f, l, t });
      } else if (idleTicks < 3) {
        idleTicks++;
        link.send("drive", { f: 0, l: 0, t: 0 });
      }
    }, 50);
    return () => clearInterval(timer);
  });

  let lookTimer = 0;
  function sendLook(): void {
    if (lookTimer) return;
    lookTimer = window.setTimeout(() => {
      lookTimer = 0;
      link.send("look", { yaw: Math.round(-look.x * 90), pitch: Math.round(look.y * 45), tilt });
    }, 60);
  }

  function sendLean(): void {
    link.send("lean", lean.lean || lean.bow || lean.height ? { ...lean } : { off: true });
  }

  // When a move ends, or the duck is reset, the stage centres the head; follow it.
  $effect(() => {
    const l = live?.look;
    if (l && l.yaw === 0 && l.pitch === 0 && (look.x !== 0 || look.y !== 0) && !lookTimer) look = { x: 0, y: 0 };
    if (l && l.tilt === 0 && tilt !== 0 && !lookTimer) tilt = 0;
    if (live && live.lean === null && (lean.lean || lean.bow || lean.height)) lean = { lean: 0, bow: 0, height: 0 };
  });

  function refreshKeys(): void {
    const has = (...names: string[]): boolean => names.some((n) => keys.has(n));
    keyWalk = {
      f: (has("w", "arrowup") ? 1 : 0) - (has("s", "arrowdown") ? 1 : 0),
      t: (has("a", "arrowleft") ? 1 : 0) - (has("d", "arrowright") ? 1 : 0),
      l: (has("q") ? 1 : 0) - (has("e") ? 1 : 0),
    };
  }

  function typing(event: KeyboardEvent): boolean {
    const target = event.target as HTMLElement | null;
    return !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable);
  }

  function keydown(event: KeyboardEvent): void {
    if (typing(event) || event.metaKey || event.ctrlKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key === " ") {
      event.preventDefault();
      link.send("halt");
      return;
    }
    if (["w", "a", "s", "d", "q", "e", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key)) {
      event.preventDefault();
      keys.add(key);
      refreshKeys();
    }
  }

  function keyup(event: KeyboardEvent): void {
    keys.delete(event.key.toLowerCase());
    refreshKeys();
  }

  function blur(): void {
    keys.clear();
    refreshKeys();
  }

  async function toggleRecord(): Promise<void> {
    if (recording) {
      const reply = await link.ask<{ ok?: boolean; steps?: import("../../shared/moves/schema.ts").MoveStep[] }>("finishRecording");
      const steps = reply.steps ?? [];
      if (steps.length === 0) {
        link.note("info", "Nothing was recorded — move the sticks or press a trick while recording.");
        return;
      }
      ui.edit({ name: "", steps, footwear: link.footwear, author: "you" });
    } else {
      const reply = await link.ask("record");
      if (!reply.ok) link.note("warn", String(reply.reason ?? "Recording could not start."));
    }
  }

  function beak(open: number): void {
    link.send("beak", { open });
  }
</script>

<svelte:window onkeydown={keydown} onkeyup={keyup} onblur={blur} />

<div class="deck" onpointerdowncapture={unlockAudio}>
  {#if !link.boot?.onboard}<Ask />{/if}

  <div class="tricks" role="group" aria-label="Tricks">
    {#if !wheels}
      <button class="trick" onclick={() => link.skill(seated ? "stand" : "sit")} disabled={!live?.ready}>
        <Icon name={seated ? "up" : "sit"} />{seated ? "Stand up" : "Sit"}
      </button>
    {/if}
    {#each skills as skill (skill.name)}
      <button class="trick" class:flip={skill.name === "kick_right"} onclick={() => link.skill(skill.name)} disabled={!live?.ready || seated} title={skill.about}>
        <Icon name={SKILL_ICON[skill.name] ?? "bolt"} />{SKILL_LABEL[skill.name] ?? skill.label}
      </button>
    {/each}
    {#each own as name (name)}
      <button class="trick" onclick={() => link.skill(name)} disabled={!live?.ready || seated} title="A skill this duck has beyond the usual ones"><Icon name="bolt" />{said(name)}</button>
    {/each}
    {#each link.boot?.sounds ?? [] as tag (tag)}
      <button class="trick voice" onclick={() => link.send("sound", { tag })}><Icon name="sound" />{SOUND_LABEL[tag] ?? tag}</button>
    {/each}
  </div>

  <div class="sticks">
    <div class="stick">
      <Stick label="Walk" bind:value={walk} hintY={wheels ? "roll" : "walk"} hintX="turn" disabled={!live?.ready} />
    </div>
    <div class="middle">
      <button
        class="btn round big"
        aria-label="Open the beak"
        title="Hold to open the beak"
        onpointerdown={() => beak(1)}
        onpointerup={() => beak(0)}
        onpointerleave={() => beak(0)}
        onpointercancel={() => beak(0)}
      ><Icon name="beak" /></button>
      <button class="btn round big rec" class:on={!!recording} aria-pressed={!!recording} onclick={toggleRecord} title={recording ? "Stop and keep the recording" : "Record what you do as a move"}>
        <Icon name={recording ? "stop" : "record"} size={20} />
      </button>
      <span class="small quiet num">{recording ? `${recording.seconds.toFixed(0)} s` : "Record"}</span>
    </div>
    <div class="stick">
      <Stick label="Look around" holds bind:value={look} onchange={sendLook} hintY="look" disabled={wheels || !live?.ready} />
    </div>
  </div>

  {#if wheels}
    <p class="small quiet centre">On wheels the head and body stay still — moving them can tip the duck over.</p>
  {:else}
    <div class="line more">
      <div class="seg" role="group" aria-label="Sidestep">
        <button onpointerdown={() => (strafe = 1)} onpointerup={() => (strafe = 0)} onpointerleave={() => (strafe = 0)} onpointercancel={() => (strafe = 0)} disabled={!live?.ready}><Icon name="back" size={16} />Step</button>
        <button onpointerdown={() => (strafe = -1)} onpointerup={() => (strafe = 0)} onpointerleave={() => (strafe = 0)} onpointercancel={() => (strafe = 0)} disabled={!live?.ready}>Step<Icon name="next" size={16} /></button>
      </div>
      <button class="btn small" aria-expanded={pose} onclick={() => (pose = !pose)}>Lean and tilt<Icon name={pose ? "up" : "down"} size={16} /></button>
    </div>
    {#if pose}
      <div class="pose">
        <label>Lean <input type="range" min="-12" max="12" step="1" bind:value={lean.lean} oninput={sendLean} /><span class="num">{lean.lean}°</span></label>
        <label>Bow <input type="range" min="-12" max="12" step="1" bind:value={lean.bow} oninput={sendLean} /><span class="num">{lean.bow}°</span></label>
        <label>Head tilt <input type="range" min="-17" max="17" step="1" bind:value={tilt} oninput={sendLook} /><span class="num">{tilt}°</span></label>
        <button class="btn small" onclick={() => { lean = { lean: 0, bow: 0, height: 0 }; tilt = 0; look = { x: 0, y: 0 }; sendLean(); sendLook(); }}>Straighten up</button>
      </div>
    {/if}
  {/if}

  <p class="small quiet keys">Keys: W A S D or the arrows to walk, Q and E to sidestep, space to stop.</p>
</div>

<style>
  .deck { display: grid; gap: 12px; padding: 12px 14px 16px; align-content: start; }
  .tricks { display: flex; gap: 8px; overflow-x: auto; scrollbar-width: none; margin: 0 -14px; padding: 2px 14px; }
  .tricks::-webkit-scrollbar { display: none; }
  .trick {
    flex: none; display: inline-flex; align-items: center; gap: 7px; min-height: 46px; padding: 0 15px 0 12px; border-radius: 14px;
    background: var(--snow); box-shadow: inset 0 0 0 1.5px var(--ice-3), 0 2px 0 var(--ice-3);
    font-family: var(--display); font-weight: 620; font-size: 15px;
  }
  .trick:active:not(:disabled) { transform: translateY(2px); box-shadow: inset 0 0 0 1.5px var(--ice-3); }
  .trick:disabled { opacity: 0.45; }
  .trick.flip :global(svg) { transform: scaleX(-1); }
  .trick.voice { background: none; box-shadow: inset 0 0 0 1.5px var(--ice-3); color: var(--ink-2); }
  .sticks { display: grid; grid-template-columns: 1fr auto 1fr; gap: 12px; align-items: center; }
  .stick { max-width: 168px; width: 100%; justify-self: center; }
  .middle { display: grid; gap: 8px; justify-items: center; }
  .big { width: 52px; min-height: 52px; }
  .rec { color: var(--krill); }
  .rec.on { background: var(--krill); color: #fff; animation: pulse 1.1s ease-in-out infinite; }
  @keyframes pulse { 50% { box-shadow: 0 0 0 7px rgb(229 72 77 / 0.18); } }
  .more { justify-content: space-between; }
  .pose { display: grid; gap: 8px; padding: 12px; border-radius: 14px; background: var(--snow); }
  .pose label { display: grid; grid-template-columns: 78px 1fr 42px; align-items: center; gap: 10px; font-size: 14.5px; }
  .pose input { width: 100%; accent-color: var(--sea); }
  .pose span { text-align: right; color: var(--ink-2); }
  .centre { text-align: center; }
  .keys { display: none; }
  @media (hover: hover) and (pointer: fine) { .keys { display: block; } }
</style>
