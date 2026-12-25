<script lang="ts">
  // Everything about one move: where it goes, what it is made of, what you can do with it.
  import type { Move } from "../../shared/moves/schema.ts";
  import { link } from "../lib/link.svelte.ts";
  import { reportLine, seconds } from "../lib/track.ts";
  import { ui } from "../lib/ui.svelte.ts";
  import { stepSentence } from "../lib/words.ts";
  import Ask from "./Ask.svelte";
  import Icon from "./Icon.svelte";
  import Track from "./Track.svelte";

  let { move, onplay }: { move: Move; onplay: (move: Move) => void } = $props();

  const report = $derived(link.report(move));
  const starter = $derived(move.author === "built-in");
  const mine = $derived(link.galleries.filter((g) => !g.locked));
  let confirming = $state(false);
  let busy = $state(false);

  function close(): void {
    ui.open = null;
  }

  async function duplicate(): Promise<void> {
    busy = true;
    try {
      const copy = await link.saveMove({ ...move, id: undefined, name: `${move.name} copy`.slice(0, 48), author: starter ? "you" : move.author });
      link.note("done", `Made “${copy.name}”.`);
      ui.open = copy.id;
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    } finally {
      busy = false;
    }
  }

  async function remove(): Promise<void> {
    busy = true;
    try {
      await link.deleteMove(move.id);
      link.note("done", `Deleted “${move.name}”.`);
      close();
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    } finally {
      busy = false;
    }
  }

  async function file(gallery: string): Promise<void> {
    try {
      await link.saveMove({ ...move, gallery });
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    }
  }

  function measured(index: number): string {
    const step = report?.steps[index];
    if (!step) return "";
    const parts: string[] = [];
    const f = Math.round(step.forward * 100), l = Math.round(step.left * 100), t = Math.round(step.turned);
    if (Math.abs(f) >= 2) parts.push(`${Math.abs(f)} cm ${f > 0 ? "ahead" : "back"}`);
    if (Math.abs(l) >= 2) parts.push(`${Math.abs(l)} cm ${l > 0 ? "left" : "right"}`);
    if (Math.abs(t) >= 5) parts.push(`${Math.abs(t)}° ${t > 0 ? "left" : "right"}`);
    return parts.join(", ");
  }
</script>

<div class="sheet-back" role="presentation" onclick={(e) => e.target === e.currentTarget && close()}>
  <div class="sheet stack" role="dialog" aria-modal="true" aria-label={move.name}>
    <div class="spread">
      <h2>{move.name}</h2>
      <button class="btn round bare" aria-label="Close" onclick={close}><Icon name="close" /></button>
    </div>

    <div class="top">
      <div class="art"><Track {report} footwear={move.footwear} detail /></div>
      <div class="stack facts">
        {#if move.description}<p>{move.description}</p>{/if}
        <p class="small quiet num">
          {#if report}{reportLine(report)} in {seconds(report.seconds)}, measured in the simulator {report.footwear === "wheels" ? "on wheels" : "on feet"}.{:else}Not tried in the simulator yet.{/if}
        </p>
        {#if move.prompt}<p class="small quiet">Written by AI from “{move.prompt}”.</p>{/if}
      </div>
    </div>

    {#if report?.fell}<p class="notice bad">The simulated duck fell over doing this move.</p>{/if}
    {#each report?.warnings ?? [] as warning (warning)}<p class="notice">{warning}</p>{/each}

    <div class="line actions">
      <button class="btn go" onclick={() => onplay(move)}><Icon name="play" size={18} />Play</button>
      <button class="btn firm" onclick={() => ui.edit(move)}><Icon name="edit" size={18} />{starter ? "Edit a copy" : "Edit"}</button>
      <button class="btn" disabled={busy} onclick={duplicate}><Icon name="copy" size={18} />Duplicate</button>
    </div>

    <ol class="steps">
      {#each move.steps as step, i (i)}
        <li>
          <span class="what">{stepSentence(step)}{#if step.note}<span class="quiet"> — {step.note}</span>{/if}</span>
          <span class="quiet num how">{step.skill ? "" : seconds(step.seconds)}{#if measured(i)}<br />{measured(i)}{/if}</span>
        </li>
      {/each}
    </ol>

    {#if link.settings?.ai.provider !== "off"}
      <Ask base={move} placeholder="Change it: make it twice as long, add a kick…" />
    {/if}

    {#if !starter}
      <div class="spread foot">
        <label class="keep small">Kept in
          <select class="field" value={move.gallery} onchange={(e) => file(e.currentTarget.value)}>
            {#each mine as gallery (gallery.id)}<option value={gallery.id}>{gallery.name}</option>{/each}
          </select>
        </label>
        {#if confirming}
          <span class="line">
            <button class="btn stop small" disabled={busy} onclick={remove}>Delete it</button>
            <button class="btn small" onclick={() => (confirming = false)}>Keep</button>
          </span>
        {:else}
          <button class="btn bare small del" onclick={() => (confirming = true)}><Icon name="trash" size={18} />Delete</button>
        {/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .top { display: grid; grid-template-columns: 148px 1fr; gap: 14px; align-items: start; }
  .facts { align-content: start; }
  .actions .btn { flex: 1; }
  .steps { margin: 0; padding: 4px 0; list-style: none; counter-reset: step; background: var(--snow); border-radius: 14px; }
  .steps li { counter-increment: step; display: flex; justify-content: space-between; gap: 12px; padding: 9px 14px 9px 44px; position: relative; font-size: 15px; }
  .steps li + li { border-top: 1px solid var(--ice); }
  .steps li::before { content: counter(step); position: absolute; left: 14px; top: 9px; width: 20px; text-align: right; color: var(--ink-3); font-variant-numeric: tabular-nums; }
  .how { text-align: right; font-size: 13.5px; flex: none; }
  .keep { display: flex; align-items: center; gap: 8px; color: var(--ink-2); }
  .keep select { width: auto; min-height: 38px; padding-top: 6px; padding-bottom: 6px; }
  .del { color: var(--krill-deep); }
  @media (max-width: 420px) { .top { grid-template-columns: 112px 1fr; } }
</style>
