<script lang="ts">
  // What the AI came back with: the move, what the simulator measured, and
  // what to do with it. Nothing reaches a duck until Play is pressed.
  import { link } from "../lib/link.svelte.ts";
  import { reportLine, seconds } from "../lib/track.ts";
  import { ui } from "../lib/ui.svelte.ts";
  import { stepSentence } from "../lib/words.ts";
  import Icon from "./Icon.svelte";
  import Track from "./Track.svelte";

  const result = $derived(ui.proposal!);
  let saving = $state(false);

  const existing = $derived(result.provider === "off" || link.moves.some((m) => m.id === result.move.id && m.updatedAt === result.move.updatedAt));

  async function play(): Promise<void> {
    if (await link.play(result.move)) {
      ui.proposal = null;
      if (ui.page !== "play" && ui.page !== "moves") ui.go("play");
    }
  }

  async function save(): Promise<void> {
    saving = true;
    try {
      const saved = await link.saveMove(result.move);
      link.note("done", `Saved “${saved.name}”.`);
      ui.proposal = null;
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    } finally {
      saving = false;
    }
  }
</script>

<div class="sheet-back" role="presentation" onclick={(e) => e.target === e.currentTarget && (ui.proposal = null)}>
  <div class="sheet stack" role="dialog" aria-modal="true" aria-label={result.move.name}>
    <div class="spread">
      <h2>{result.move.name}</h2>
      <button class="btn round bare" aria-label="Close" onclick={() => (ui.proposal = null)}><Icon name="close" /></button>
    </div>
    <div class="top">
      <div class="art"><Track report={result.report} detail /></div>
      <div class="stack facts">
        {#if result.say}<p>{result.say}</p>{/if}
        <p class="small quiet num">{reportLine(result.report)} in {seconds(result.report.seconds)}.</p>
        {#if result.provider !== "off"}
          <p class="small quiet">Written by {result.provider === "claude" ? "Claude" : result.model}{result.rounds > 1 ? ", corrected once after the simulator's numbers" : ""}.</p>
        {/if}
      </div>
    </div>
    {#if result.report.fell}
      <p class="notice bad">The simulated duck fell over doing this. Change it before trying it on a real duck.</p>
    {/if}
    {#each result.report.warnings as warning (warning)}
      <p class="notice">{warning}</p>
    {/each}
    <ol class="steps">
      {#each result.move.steps as step, i (i)}
        <li><span>{stepSentence(step)}</span><span class="quiet num">{step.skill ? "" : seconds(step.seconds)}</span></li>
      {/each}
    </ol>
    <div class="line actions">
      <button class="btn go" onclick={play}><Icon name="play" size={18} />Play</button>
      {#if !existing}
        <button class="btn firm" disabled={saving} onclick={save}>Save move</button>
      {/if}
      <button class="btn" onclick={() => ui.edit(result.move)}><Icon name="edit" size={18} />Edit</button>
    </div>
  </div>
</div>

<style>
  .top { display: grid; grid-template-columns: 148px 1fr; gap: 14px; align-items: start; }
  .facts { align-content: start; }
  .steps { margin: 0; padding: 4px 0; list-style: none; counter-reset: step; background: var(--snow); border-radius: 14px; }
  .steps li { counter-increment: step; display: flex; justify-content: space-between; gap: 12px; padding: 9px 14px 9px 44px; position: relative; font-size: 15px; }
  .steps li + li { border-top: 1px solid var(--ice); }
  .steps li::before { content: counter(step); position: absolute; left: 14px; top: 9px; width: 20px; text-align: right; color: var(--ink-3); font-variant-numeric: tabular-nums; }
  .actions .btn { flex: 1; }
  @media (max-width: 420px) { .top { grid-template-columns: 112px 1fr; } }
</style>
