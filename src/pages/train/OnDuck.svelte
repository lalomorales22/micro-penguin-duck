<script lang="ts">
  // What this app has put on the duck on stage, and the way to take each one off again.
  import { link, sentence } from "../../lib/link.svelte.ts";

  const who = $derived(link.duck?.onStage?.name ?? null);
  const onDuck = $derived(link.onDuck);
  let busy = $state("");

  $effect(() => {
    // Asked again whenever a different duck takes the stage.
    link.onDuck = null;
    if (who) void link.loadDuckBrains().catch(() => undefined);
  });

  async function takeOff(entry: { slot: string | null; skill: string | null }): Promise<void> {
    busy = entry.slot ?? entry.skill ?? "";
    try {
      const { result } = await link.removeDuckBrain(entry.slot ? { slot: entry.slot } : { skill: entry.skill ?? "" });
      if (!result.ok) link.note("warn", sentence(result.reason));
    } catch (error) {
      link.note("warn", (error as Error).message);
    } finally {
      busy = "";
    }
  }

  const JOB: Record<string, string> = { walk: "Walking", stand: "Standing still", sitstand: "Sitting and standing", ground_pick: "The pick", kick_left: "Left kick", kick_right: "Right kick", roulade: "Forward roll" };
</script>

{#if who && onDuck}
  <section class="panel stack">
    <h2>On {who}</h2>
    {#if !onDuck.ready}
      <p class="notice plain">{onDuck.why}</p>
    {:else if onDuck.mine.length === 0}
      <p class="small quiet">It is running only its own brains.</p>
    {:else}
      <ul class="list">
        {#each onDuck.mine as entry (entry.slot ?? entry.skill)}
          <li class="spread">
            <span class="grow">
              <strong>{entry.slot ? (JOB[entry.slot] ?? entry.slot) : entry.skill}</strong>
              <span class="small quiet file">{entry.file}{entry.error ? `, not running: ${entry.error}` : ""}</span>
            </span>
            <button class="btn small" disabled={busy !== ""} onclick={() => takeOff(entry)}>{busy === (entry.slot ?? entry.skill) ? "Taking it off…" : "Take it off"}</button>
          </li>
        {/each}
      </ul>
      <p class="small quiet">Taking one off gives that job back to the duck's own brain.</p>
    {/if}
  </section>
{/if}

<style>
  h2 { font-size: 20px; margin: 0; }
  p { margin: 0; }
  .list { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
  .grow { display: grid; gap: 2px; }
  .file { overflow-wrap: anywhere; }
</style>
