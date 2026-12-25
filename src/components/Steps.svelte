<script lang="ts">
  // A job done on the duck, one step under the other, each with what was found.
  import type { FlashStep } from "../../server/robot/flash.ts";

  let { steps }: { steps: FlashStep[] } = $props();

  const WORD: Record<FlashStep["status"], string> = { todo: "Waiting", doing: "Working", ok: "Fine", warn: "Caution", failed: "Stopped here", skipped: "Skipped" };
</script>

<ol class="steps">
  {#each steps as step (step.id)}
    <li class={step.status}>
      <span class="mark" aria-hidden="true">
        {#if step.status === "ok"}<svg viewBox="0 0 16 16"><path d="M3.5 8.5l3 3 6-7" /></svg>
        {:else if step.status === "warn"}<svg viewBox="0 0 16 16"><path d="M8 3.500v5.500M8 12v.500" /></svg>
        {:else if step.status === "failed"}<svg viewBox="0 0 16 16"><path d="M4.500 4.500l7 7M11.500 4.500l-7 7" /></svg>
        {:else if step.status === "skipped"}<svg viewBox="0 0 16 16"><path d="M4.500 8h7" /></svg>
        {/if}
      </span>
      <span class="what">
        <span class="title">{step.title}<span class="sr"> — {WORD[step.status]}</span></span>
        {#if step.detail}<span class="detail">{step.detail}</span>{/if}
      </span>
    </li>
  {/each}
</ol>

<style>
  .steps { list-style: none; margin: 0; padding: 0; display: grid; gap: 2px; }
  li { display: grid; grid-template-columns: 22px 1fr; gap: 10px; padding: 7px 0; align-items: start; }
  .mark { width: 22px; height: 22px; border-radius: 50%; display: grid; place-items: center; background: var(--ice-2); margin-top: 1px; }
  .mark svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; stroke-linejoin: round; }
  .ok .mark { background: var(--lichen); color: #fff; }
  .warn .mark { background: var(--beak); color: var(--ink); }
  .failed .mark { background: var(--krill); color: #fff; }
  .skipped .mark { color: var(--ink-3); }
  .doing .mark { background: none; border: 2.5px solid var(--ice-3); border-top-color: var(--sea); animation: turn 0.8s linear infinite; }
  .what { display: grid; gap: 1px; min-width: 0; }
  .title { font-weight: 600; line-height: 1.35; }
  .todo .title, .skipped .title { color: var(--ink-3); font-weight: 500; }
  .detail { font-size: 14px; line-height: 1.4; color: var(--ink-2); overflow-wrap: anywhere; }
  .failed .detail { color: #8f2327; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  @keyframes turn { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .doing .mark { animation: none; border-top-color: var(--ice-3); background: var(--sea); } }
</style>
