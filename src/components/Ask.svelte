<script lang="ts">
  // "Tell the duck what to do." One box: with AI on it writes a new move and
  // tries it in the simulator; with AI off it finds the closest move you have.
  import { link } from "../lib/link.svelte.ts";
  import { ui } from "../lib/ui.svelte.ts";
  import Icon from "./Icon.svelte";

  let {
    base = undefined,
    placeholder = "",
    examples = [],
  }: {
    base?: import("../../shared/moves/schema.ts").Move;
    placeholder?: string;
    /** Things to ask for, offered as one-tap starters. */
    examples?: string[];
  } = $props();

  let prompt = $state("");
  let working = $state(false);
  let error = $state("");
  let abort: AbortController | null = null;
  let waited = $state(0);
  let timer = 0;

  const provider = $derived(link.settings?.ai.provider ?? "off");
  const hint = $derived(
    placeholder ||
      (provider === "off" ? "Search your moves — AI is switched off" : link.footwear === "wheels" ? "Glide forward, spin around and crouch…" : "Walk in a circle, then take a bow…"),
  );

  async function submit(event: Event): Promise<void> {
    event.preventDefault();
    const text = prompt.trim();
    if (!text || working) return;
    working = true;
    error = "";
    waited = 0;
    timer = window.setInterval(() => waited++, 1000);
    abort = new AbortController();
    try {
      ui.proposal = await link.compose(text, link.footwear, base, abort.signal);
      prompt = "";
    } catch (problem) {
      if ((problem as Error).name !== "AbortError") error = (problem as Error).message;
    } finally {
      working = false;
      clearInterval(timer);
      abort = null;
    }
  }
</script>

<form class="ask" onsubmit={submit}>
  <div class="box" class:working>
    <span class="lead"><Icon name="spark" size={20} /></span>
    <input bind:value={prompt} placeholder={hint} aria-label="Tell the duck what to do" enterkeyhint="send" maxlength="600" disabled={working} />
    {#if working}
      <button type="button" class="btn small" onclick={() => abort?.abort()}>Cancel</button>
    {:else}
      <button class="btn go small" disabled={!prompt.trim()}>{provider === "off" ? "Find" : base ? "Change" : "Make it"}</button>
    {/if}
  </div>
  {#if examples.length && !working}
    <div class="examples">
      {#each examples as example (example)}
        <button type="button" onclick={() => (prompt = example)}>{example}</button>
      {/each}
    </div>
  {/if}
  {#if working}
    <p class="small quiet wait" role="status">
      {provider === "claude" ? "Claude is" : "The local model is"} writing the move, then the simulator tries it{waited > 4 ? ` — ${waited} s` : ""}…
    </p>
  {/if}
  {#if error}
    <p class="notice bad" role="alert">{error}{#if /AI page/.test(error)} <button type="button" class="btn bare small" onclick={() => ui.go("ai")}>Open the AI page</button>{/if}</p>
  {/if}
</form>

<style>
  .ask { display: grid; gap: 8px; }
  .box { display: flex; align-items: center; gap: 6px; padding: 5px 5px 5px 12px; border-radius: 999px; background: var(--snow); box-shadow: inset 0 0 0 1.5px var(--ice-3); }
  .box:focus-within { box-shadow: inset 0 0 0 2px var(--sea); }
  .box.working { background: linear-gradient(100deg, var(--snow) 30%, #fff3d6 50%, var(--snow) 70%); background-size: 220% 100%; animation: think 1.6s linear infinite; }
  @keyframes think { from { background-position: 100% 0; } to { background-position: -120% 0; } }
  .lead { color: var(--sea); display: grid; }
  input { flex: 1; min-width: 0; border: 0; outline: 0; background: none; min-height: 38px; font-size: 16px; }
  input::placeholder { color: var(--ink-3); }
  .wait { padding-left: 14px; }
  .examples { display: flex; flex-wrap: wrap; gap: 6px; }
  .examples button { padding: 7px 12px; border-radius: 999px; font-size: 14px; color: var(--sea-deep); box-shadow: inset 0 0 0 1.5px var(--ice-3); text-align: left; }
</style>
