<script lang="ts">
  // Train: three ways to make the duck better at something, from a minute of
  // practice in the simulator to a brand-new neural network.
  import { link } from "../lib/link.svelte.ts";
  import Brains from "./train/Brains.svelte";
  import OnDuck from "./train/OnDuck.svelte";
  import Practice from "./train/Practice.svelte";
  import Teach from "./train/Teach.svelte";

  type Part = "practice" | "brains" | "skill";
  let part = $state<Part>((["practice", "brains", "skill"] as const).find((p) => sessionStorage.getItem("mpd-train") === p) ?? "practice");
  const show = (next: Part): void => {
    part = next;
    sessionStorage.setItem("mpd-train", next);
  };
</script>

<div class="train">
  <h1>Train</h1>
  {#if link.boot?.onboard}
    <p class="notice plain">Training happens in the app on your computer, where the simulator is. What you make there is sent here: moves appear under Moves, and brains go straight into the duck.</p>
    <OnDuck />
  {:else}
    <div class="seg parts" role="group" aria-label="What to train">
      <button aria-pressed={part === "practice"} onclick={() => show("practice")}>Practise a move</button>
      <button aria-pressed={part === "brains"} onclick={() => show("brains")}>Brains</button>
      <button aria-pressed={part === "skill"} onclick={() => show("skill")}>Teach a skill</button>
    </div>
    {#if part === "practice"}<Practice />
    {:else if part === "brains"}<Brains />
    {:else}<Teach />{/if}
  {/if}
</div>

<style>
  .train { display: grid; gap: 14px; padding: 18px 16px 32px; align-content: start; max-width: 620px; margin: 0 auto; }
  h1 { font-size: 30px; }
  .parts { justify-self: start; flex-wrap: wrap; }
</style>
