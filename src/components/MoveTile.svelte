<script lang="ts">
  import { moveSeconds, type Move } from "../../shared/moves/schema.ts";
  import { link } from "../lib/link.svelte.ts";
  import { seconds } from "../lib/track.ts";
  import Icon from "./Icon.svelte";
  import Track from "./Track.svelte";

  let { move, onopen, onplay }: { move: Move; onopen: () => void; onplay: () => void } = $props();

  const report = $derived(link.report(move));
  const playing = $derived(link.state?.playing?.moveId === move.id);
  const other = $derived(move.footwear !== "any" && move.footwear !== link.footwear);
</script>

<article class="move" class:playing>
  <button class="art" onclick={onopen} aria-label={`Open ${move.name}`}>
    <Track {report} footwear={move.footwear} />
  </button>
  <button class="go" onclick={playing ? () => link.send("stopMove") : onplay} aria-label={playing ? `Stop ${move.name}` : `Play ${move.name}`}>
    <Icon name={playing ? "stop" : "play"} size={18} />
  </button>
  <button class="meta" onclick={onopen} tabindex="-1">
    <span class="name">{move.name}</span>
    <span class="facts num">
      {seconds(report?.seconds ?? moveSeconds(move))}
      {#if move.footwear === "wheels"}<span class="badge" class:warn={other}><Icon name="wheel" size={13} />wheels</span>{/if}
      {#if move.footwear === "feet" && other}<span class="badge warn"><Icon name="foot" size={13} />feet</span>{/if}
      {#if move.author === "ai"}<span class="badge ai">AI</span>{/if}
      {#if report?.fell}<span class="badge bad">falls</span>{/if}
    </span>
  </button>
</article>

<style>
  .move { position: relative; display: grid; background: var(--snow); border-radius: var(--r-tile); padding: 6px 6px 8px; box-shadow: 0 1px 0 var(--ice-3); }
  .move.playing { box-shadow: 0 0 0 2.5px var(--beak); }
  .art { display: block; border-radius: 10px; overflow: hidden; }
  .go {
    position: absolute; right: 12px; top: calc(100% - 96px); width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center;
    background: var(--beak); color: var(--ink); box-shadow: 0 4px 10px -4px rgb(18 35 58 / 0.6), inset 0 -2px 0 var(--beak-deep);
  }
  .go:active { transform: scale(0.94); }
  .playing .go { background: var(--krill); color: #fff; box-shadow: inset 0 -2px 0 var(--krill-deep); }
  .meta { display: grid; gap: 2px; text-align: left; padding: 8px 6px 0; min-height: 52px; align-content: start; }
  .name { font-family: var(--display); font-weight: 650; font-size: 15.5px; line-height: 1.15; padding-right: 38px; }
  .facts { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; font-size: 13px; color: var(--ink-3); }
  .facts .badge { font-size: 11.5px; padding: 1px 6px; }
</style>
