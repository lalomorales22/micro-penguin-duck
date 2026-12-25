<script lang="ts">
  // What floats over the 3D view: what the duck is doing, what it is wearing,
  // and the buttons that act on the duck itself rather than on a page.
  import { link } from "../lib/link.svelte.ts";
  import { unlockAudio } from "../lib/sounds.ts";
  import { statusOf } from "../lib/words.ts";
  import Icon from "./Icon.svelte";

  let { full = false }: { full?: boolean } = $props();

  const live = $derived(link.state);
  const status = $derived(statusOf(live));
  const hasBall = $derived(link.scene?.props.some((p) => p.kind === "ball") ?? false);
  let switching = $state(false);
  let menu = $state(false);

  async function wear(footwear: "feet" | "wheels"): Promise<void> {
    if (switching || live?.footwear === footwear) return;
    switching = true;
    await link.arrange({ footwear });
    switching = false;
  }

  async function go(playground: string): Promise<void> {
    menu = false;
    switching = true;
    await link.arrange({ playground });
    switching = false;
  }

  function push(): void {
    // A firm shove from a random side: enough to make it stagger, sometimes to topple it.
    const angle = Math.random() * Math.PI * 2;
    link.send("shove", { f: Math.cos(angle) * 0.75, l: Math.sin(angle) * 0.75 });
  }
</script>

<div class="top">
  <div class="status" data-tone={status.tone}>
    <span class="dot"></span>
    <span class="who">{live?.source === "duck" ? (link.duck?.onStage?.name ?? "Your duck") : "Simulator"}</span>
    <span class="what">{status.text}</span>
  </div>
  <div class="seg wear" role="group" aria-label="What the duck is wearing">
    <button aria-pressed={live?.footwear === "feet"} disabled={switching} onclick={() => wear("feet")}><Icon name="foot" size={18} />Feet</button>
    <button aria-pressed={live?.footwear === "wheels"} disabled={switching} onclick={() => wear("wheels")}><Icon name="wheel" size={18} />Wheels</button>
  </div>
</div>

<div class="bottom">
  <button class="btn stop" onclick={() => { unlockAudio(); link.send("halt"); }}><Icon name="stop" size={20} />Stop</button>
  {#if full}
    <div class="line tools">
      {#if live?.limp || !live?.awake}
        <button class="btn go small" onclick={() => link.send("power", { action: "start" })}><Icon name="wake" size={18} />Wake up</button>
      {:else}
        <button class="btn small" onclick={() => link.send("power", { action: "rest" })}><Icon name="sleep" size={18} />Sleep</button>
      {/if}
      {#if live?.source !== "duck"}
        <button class="btn small" onclick={() => link.send("reset")} title="Stand the simulated duck back where it started"><Icon name="reset" size={18} />Reset</button>
        <button class="btn small" onclick={push} title="Give the simulated duck a shove"><Icon name="push" size={18} />Push</button>
        {#if hasBall}
          <button class="btn small" onclick={() => link.send("kickoff", { side: "left" })} title="Roll the ball to the duck's left foot"><Icon name="ball" size={18} />Ball to foot</button>
        {/if}
        <div class="place">
          <button class="btn small" aria-expanded={menu} onclick={() => (menu = !menu)}>{link.boot?.playgrounds.find((p) => p.id === live?.playground)?.label ?? "Floor"}<Icon name="down" size={16} /></button>
          {#if menu}
            <div class="menu" role="menu">
              {#each link.boot?.playgrounds ?? [] as place (place.id)}
                <button role="menuitemradio" aria-checked={place.id === live?.playground} onclick={() => go(place.id)}>{place.label}</button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .top, .bottom { position: absolute; left: 0; right: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px; pointer-events: none; padding: 0 calc(10px + var(--safe-r)) 0 calc(10px + var(--safe-l)); }
  .top { top: calc(10px + var(--safe-t)); }
  .bottom { bottom: 10px; align-items: flex-end; }
  .top > *, .bottom > * { pointer-events: auto; }
  .status {
    display: inline-flex; align-items: center; gap: 8px; min-height: 40px; padding: 0 14px 0 12px; border-radius: 999px;
    background: rgb(18 35 58 / 0.86); color: var(--snow); font-size: 14.5px; max-width: 62%;
    backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px);
  }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--lichen); flex: none; }
  .status[data-tone="busy"] .dot { background: var(--beak); }
  .status[data-tone="off"] .dot { background: #8da0b4; }
  .status[data-tone="bad"] .dot { background: var(--krill); }
  .who { font-family: var(--display); font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .what { color: #c8d6e2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: none; max-width: 60%; }
  .wear { background: rgb(251 253 254 / 0.8); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); box-shadow: 0 2px 8px -3px rgb(18 35 58 / 0.4); }
  .wear button[aria-pressed="true"] { background: var(--ink); color: var(--snow); }
  .tools { justify-content: flex-end; gap: 6px; }
  .tools .btn { background: rgb(251 253 254 / 0.9); box-shadow: 0 2px 8px -3px rgb(18 35 58 / 0.4); }
  .tools .btn.go { background: var(--beak); }
  .stop { min-height: 52px; padding: 0 22px; font-size: 17px; box-shadow: inset 0 -3px 0 var(--krill-deep), 0 6px 16px -6px rgb(229 72 77 / 0.8); }
  .place { position: relative; }
  .menu { position: absolute; right: 0; bottom: calc(100% + 6px); min-width: 190px; background: var(--snow); border-radius: 14px; padding: 6px; box-shadow: 0 12px 30px -10px rgb(18 35 58 / 0.5); display: grid; z-index: 5; }
  .menu button { text-align: left; padding: 10px 12px; border-radius: 9px; font-size: 15px; }
  .menu button[aria-checked="true"] { background: var(--ice); font-weight: 650; }
  @media (max-width: 420px) {
    .wear button { padding: 0 10px; }
    .what { display: none; }
    .status[data-tone] .what { display: inline; max-width: 22vw; }
  }
</style>
