<script lang="ts">
  // Practice: the simulated duck tries a move over and over, keeps what lands
  // closer to the goal, and you watch it get better.
  import type { Move } from "../../../shared/moves/schema.ts";
  import Curve from "../../components/Curve.svelte";
  import Icon from "../../components/Icon.svelte";
  import Track from "../../components/Track.svelte";
  import { link } from "../../lib/link.svelte.ts";
  import { ui } from "../../lib/ui.svelte.ts";

  const footwear = $derived(link.footwear);
  const firm = (step: Move["steps"][number]): boolean =>
    !step.skill && step.walk !== undefined && Math.max(Math.abs(step.walk.forward ?? 0), Math.abs(step.walk.left ?? 0), Math.abs(step.walk.turn ?? 0)) >= 0.05;
  /** Moves with walking in them, for the footwear the duck is wearing. */
  const choices = $derived(link.moves.filter((m) => (m.footwear === "any" || m.footwear === footwear) && m.steps.some(firm)));

  let moveId = $state(ui.open ?? "");
  /** Unless one was picked, start with the move that travels furthest: it has the most to learn. */
  const furthest = $derived(choices.reduce<Move | undefined>((best, m) => ((link.report(m)?.distance ?? 0) > (best ? (link.report(best)?.distance ?? 0) : -1) ? m : best), undefined));
  const move = $derived(choices.find((m) => m.id === moveId) ?? furthest);
  const report = $derived(move ? link.report(move) : undefined);

  // The goal, in the units people think in.
  let preset = $state<"home" | "straight" | "own">("home");
  let ahead = $state(0), left = $state(0), turned = $state(0);
  let chosenFor = "";

  $effect(() => {
    if (!move || !report) return;
    if (chosenFor !== move.id) {
      // A move that ends near where it began is probably meant to come home.
      chosenFor = move.id;
      preset = Math.hypot(report.end.forward, report.end.left) < 0.35 * report.distance ? "home" : "straight";
    }
    if (preset === "home") {
      ahead = 0;
      left = 0;
      turned = Math.round(report.end.turned / 90) * 90;
    } else if (preset === "straight") {
      ahead = Math.max(10, Math.round((report.end.forward * 100) / 5) * 5);
      left = 0;
      turned = 0;
    }
  });

  const goal = $derived({ forward: (Number(ahead) || 0) / 100, left: (Number(left) || 0) / 100, turned: Number(turned) || 0 });
  const now = $derived(report ? { cm: Math.hypot(report.end.forward - goal.forward, report.end.left - goal.left) * 100, deg: Math.abs(report.end.turned - goal.turned) } : null);

  const session = $derived(link.practice);
  let starting = $state(false);
  let saved = $state("");
  let card = $state<HTMLElement | null>(null);

  async function practise(from: Move, target = goal): Promise<void> {
    starting = true;
    saved = "";
    try {
      await link.practise($state.snapshot(from) as Move, footwear, target);
      requestAnimationFrame(() => card?.scrollIntoView({ block: "start", behavior: "smooth" }));
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    } finally {
      starting = false;
    }
  }

  const off = (score: { offCm: number; offDeg: number }): string => `${Math.round(score.offCm)} cm and ${Math.round(score.offDeg)}° off`;
  const duckTime = (seconds: number): string => (seconds < 90 ? `${Math.round(seconds)} seconds` : `${Math.round(seconds / 60)} minutes`);
  const original = $derived(session ? link.moves.find((m) => m.id === session.best.move.id) : undefined);
  const improved = $derived(session ? session.before.score.miss - session.best.score.miss >= 0.5 : false);

  async function keep(replace: boolean): Promise<void> {
    if (!session) return;
    const best = $state.snapshot(session.best.move) as Move;
    try {
      const move = await link.saveMove(replace ? best : { ...best, id: undefined, name: `${best.name} (practised)`.slice(0, 60), gallery: "mine", author: "you" });
      saved = move.name;
      link.note("done", replace ? `“${move.name}” now uses the practised version.` : `Saved as “${move.name}” in My moves.`);
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    }
  }
</script>

<div class="practice">
  <p class="lede">The simulated duck tries a move again and again, changes how long it walks and how it steers, and keeps whatever lands closer to the goal. It takes about a minute — the simulator runs some forty times faster than a real duck.</p>

  {#if session}
    <section class="panel stack" bind:this={card}>
      <div>
        <h2>{session.running ? `Practising “${session.moveName}”` : `“${session.moveName}” after practice`}</h2>
        <p class="small quiet" role="status">
          {#if session.running}Round {Math.min(session.round + 1, session.rounds)} of {session.rounds}. {session.tries} tries so far, {duckTime(session.practised)} of duck time.
          {:else}{session.tries} tries, {duckTime(session.practised)} of duck time.{/if}
        </p>
      </div>

      <div class="pair">
        <figure>
          <Track report={session.before.report} goal={session.goal} also={session.best.report} detail />
          <figcaption><strong>Before</strong>{off(session.before.score)}</figcaption>
        </figure>
        <figure>
          <Track report={session.best.report} goal={session.goal} also={session.before.report} detail />
          <figcaption><strong>{session.running ? "Best so far" : "After"}</strong>{off(session.best.score)}</figcaption>
        </figure>
      </div>
      <p class="small quiet key"><span class="target"></span>The green target is where the move should end.</p>

      <Curve history={session.history} rounds={session.rounds} />

      {#if session.running}
        <button class="btn stop" onclick={() => link.stopPractice()}><Icon name="stop" size={18} />Stop practising</button>
      {:else}
        <p class="notice" class:good={session.ended === "reached" || (improved && session.ended !== "failed")} class:bad={session.ended === "failed"}>
          {session.note}
          {#if session.checked}Played twice more with different luck, it ends {off(session.checked)} — before practice it was {off(session.before.score)}.{/if}
        </p>
        {#if improved}
          <div class="line wrap">
            <button class="btn go" onclick={() => link.perform(session.best.move)}><Icon name="play" size={18} />Watch it</button>
            {#if saved}
              <span class="badge"><Icon name="check" size={14} />Saved</span>
            {:else}
              <button class="btn firm" onclick={() => keep(false)}>Save as a new move</button>
              {#if original && original.author !== "built-in"}<button class="btn" onclick={() => keep(true)}>Update “{original.name}”</button>{/if}
            {/if}
            <button class="btn" disabled={starting} onclick={() => practise(session.best.move, session.goal)}>Practise more</button>
          </div>
        {/if}
      {/if}
    </section>
  {/if}

  {#if !session?.running}
    <section class="panel stack">
      <h2>{session ? "Practise another move" : "Pick a move and a goal"}</h2>
      {#if choices.length === 0}
        <p class="notice plain">None of your moves for {footwear === "wheels" ? "wheels" : "feet"} has walking in it yet. Practice tunes how long the duck walks and turns, so make a move that goes somewhere first.</p>
        <button class="btn" onclick={() => ui.go("moves")}>Open Moves</button>
      {:else}
        <label class="row">Move
          <select class="field" value={move?.id} onchange={(e) => (moveId = e.currentTarget.value)}>
            {#each choices as choice (choice.id)}<option value={choice.id}>{choice.name}</option>{/each}
          </select>
        </label>

        <div class="stack tight">
          <span class="label">Where should it end up?</span>
          <div class="seg" role="group" aria-label="Goal">
            <button aria-pressed={preset === "home"} onclick={() => (preset = "home")}>Back at the start</button>
            <button aria-pressed={preset === "straight"} onclick={() => (preset = "straight")}>Straight ahead</button>
            <button aria-pressed={preset === "own"} onclick={() => (preset = "own")}>My own</button>
          </div>
          <div class="goal">
            <label>Ahead<span class="unit"><input class="field" type="number" inputmode="decimal" step="5" bind:value={ahead} oninput={() => (preset = "own")} />cm</span></label>
            <label>To the left<span class="unit"><input class="field" type="number" inputmode="decimal" step="5" bind:value={left} oninput={() => (preset = "own")} />cm</span></label>
            <label>Turned left<span class="unit"><input class="field" type="number" inputmode="decimal" step="15" bind:value={turned} oninput={() => (preset = "own")} />°</span></label>
          </div>
          <p class="small quiet">Measured from where the duck starts, facing the way it starts. A full spin is 360°; use minus numbers for back, right and clockwise.</p>
        </div>

        {#if report && now}
          <div class="nowrow">
            <div class="thumb"><Track {report} goal={goal} /></div>
            <p>Right now it ends <strong>{Math.round(now.cm)} cm</strong> from the target and faces <strong>{Math.round(now.deg)}°</strong> off.</p>
          </div>
        {/if}

        <button class="btn go big" disabled={!move || starting} onclick={() => move && practise(move)}><Icon name="learn" size={20} />{starting ? "Warming up…" : "Practise"}</button>
      {/if}
    </section>
  {/if}
</div>

<style>
  .practice { display: grid; gap: 14px; }
  .lede { color: var(--ink-2); }
  h2 { font-size: 20px; }
  .tight { gap: 8px; }
  .label { font-size: 14px; color: var(--ink-2); }
  .pair { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  figure { margin: 0; display: grid; gap: 6px; }
  figcaption { display: grid; font-size: 14px; color: var(--ink-2); }
  figcaption strong { color: var(--ink); font-family: var(--display); font-weight: 650; }
  .key { display: flex; align-items: center; gap: 8px; }
  .target { width: 12px; height: 12px; border-radius: 50%; box-shadow: inset 0 0 0 2px var(--lichen); flex: none; }
  .wrap { flex-wrap: wrap; }
  .goal { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
  .goal label { display: grid; gap: 4px; font-size: 13px; color: var(--ink-2); }
  .unit { display: flex; align-items: center; gap: 6px; color: var(--ink-2); font-size: 14px; }
  .unit .field { min-width: 0; padding: 10px 8px; text-align: right; font-variant-numeric: tabular-nums; }
  .nowrow { display: grid; grid-template-columns: 96px 1fr; gap: 12px; align-items: center; }
  .thumb { width: 96px; }
  .big { min-height: 54px; font-size: 18px; justify-self: stretch; }
  .seg { flex-wrap: wrap; }
</style>
