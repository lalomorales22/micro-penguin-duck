<script lang="ts">
  // The window onto the duck. One canvas for the whole app: pages decide how
  // big it is, never whether it exists, so the duck is always the same duck.
  import { onMount } from "svelte";
  import { link } from "../lib/link.svelte.ts";
  import { Viewer } from "../lib/viewer.ts";
  import Icon from "./Icon.svelte";

  let { visible = true }: { visible?: boolean } = $props();

  let canvas: HTMLCanvasElement;
  let holder: HTMLDivElement;
  let viewer: Viewer | null = null;
  let ready = $state(false);
  let failed = $state("");

  onMount(() => {
    try {
      viewer = new Viewer(canvas);
    } catch {
      failed = "This browser cannot draw the 3D view (WebGL is off). The remote and your moves still work.";
      return;
    }
    viewer.onReady = () => (ready = true);
    link.onFrame = (frame) => viewer?.push(frame);
    const observer = new ResizeObserver(() => viewer?.resize());
    observer.observe(holder);
    viewer.resize();
    viewer.start();
    const visibility = (): void => {
      if (document.hidden) viewer?.stop();
      else if (visible) viewer?.start();
    };
    document.addEventListener("visibilitychange", visibility);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      link.onFrame = null;
      viewer?.dispose();
    };
  });

  $effect(() => {
    const scene = link.scene;
    if (scene && viewer) {
      ready = false;
      viewer.setScene(scene).catch(() => (failed = "The duck's 3D model did not load. Run ./install.sh again on the computer."));
    }
  });

  $effect(() => {
    if (!viewer) return;
    if (visible && !document.hidden) {
      viewer.resize();
      viewer.start();
    } else viewer.stop();
  });

  export function resetView(): void {
    viewer?.resetView();
  }
</script>

<div class="stage" bind:this={holder}>
  <canvas bind:this={canvas} aria-label="3D view of the duck"></canvas>
  {#if failed}
    <p class="over notice bad">{failed}</p>
  {:else if !ready || link.state?.loading}
    <p class="over waiting">Getting the duck ready…</p>
  {/if}
  <button class="view" onclick={resetView} aria-label="Reset the camera" title="Reset the camera"><Icon name="view" size={20} /></button>
</div>

<style>
  .stage { position: relative; width: 100%; height: 100%; background: #eef6fa; overflow: hidden; }
  canvas { width: 100%; height: 100%; display: block; touch-action: none; outline: none; }
  .over { position: absolute; left: 50%; top: 46%; transform: translate(-50%, -50%); max-width: 80%; text-align: center; }
  .waiting { font-family: var(--display); font-weight: 600; color: var(--ink-2); }
  .view {
    position: absolute; right: calc(10px + var(--safe-r)); top: calc(58px + var(--safe-t)); width: 38px; height: 38px; border-radius: 50%;
    display: grid; place-items: center; background: rgb(251 253 254 / 0.82); color: var(--ink-2);
    box-shadow: 0 2px 8px -3px rgb(18 35 58 / 0.4);
  }
</style>
