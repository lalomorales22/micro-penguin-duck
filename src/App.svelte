<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "./components/Icon.svelte";
  import Proposal from "./components/Proposal.svelte";
  import Stage from "./components/Stage.svelte";
  import StageBar from "./components/StageBar.svelte";
  import type { IconName } from "./lib/icons.ts";
  import { link } from "./lib/link.svelte.ts";
  import { playSound, unlockAudio } from "./lib/sounds.ts";
  import { ui, type Page } from "./lib/ui.svelte.ts";
  import Ai from "./pages/Ai.svelte";
  import Duck from "./pages/Duck.svelte";
  import Moves from "./pages/Moves.svelte";
  import Play from "./pages/Play.svelte";
  import Train from "./pages/Train.svelte";

  const TABS: { id: Page; label: string; icon: IconName }[] = [
    { id: "play", label: "Play", icon: "remote" },
    { id: "moves", label: "Moves", icon: "tracks" },
    { id: "train", label: "Train", icon: "learn" },
    { id: "duck", label: "Duck", icon: "duck" },
    { id: "ai", label: "AI", icon: "spark" },
  ];

  // The copy on the duck is the remote, your moves and the duck's own page: asking a model for moves needs the simulator.
  const tabs = $derived(link.boot?.onboard ? TABS.filter((tab) => tab.id !== "ai") : TABS);

  let code = $state("");
  let codeError = $state("");
  let heard = 0;

  onMount(() => void link.start());

  // The simulated duck has no speaker: this screen makes its sounds.
  $effect(() => {
    const sound = link.state?.sound;
    if (sound && sound.n !== heard) {
      if (heard !== 0 || sound.n === 1) playSound(sound.tag);
      heard = sound.n;
    }
  });

  async function unlock(event: Event): Promise<void> {
    event.preventDefault();
    codeError = "";
    try {
      await link.unlock(code);
    } catch (problem) {
      codeError = (problem as Error).message;
    }
  }

  // On a phone the duck is on screen where it matters (Play, Moves); on a wide screen it always is.
  const stageShown = $derived(ui.page === "play" || ui.page === "moves" || ui.page === "train");
</script>

{#if link.phase === "starting"}
  <div class="gate"><p class="hello">micro-penguin-duck</p></div>
{:else if link.phase === "lost"}
  <div class="gate stack">
    <p class="hello">micro-penguin-duck</p>
    <p>The app is not running on the computer. Start it there with <strong>./start.sh</strong> — this page reconnects by itself.</p>
  </div>
{:else if link.phase === "locked"}
  <form class="gate stack" onsubmit={unlock}>
    <p class="hello">micro-penguin-duck</p>
    <p>Type the code shown on the computer (Duck page, “Use your phone”).</p>
    <input class="field code" bind:value={code} placeholder="ABCD-EFGH" autocapitalize="characters" autocomplete="off" spellcheck="false" maxlength="9" aria-label="Code" />
    {#if codeError}<p class="notice bad" role="alert">{codeError}</p>{/if}
    <button class="btn go" disabled={code.replace(/[^a-z0-9]/gi, "").length < 8}>Open the app</button>
  </form>
{:else}
  <div class="shell" data-page={ui.page} class:nostage={!stageShown} onpointerdowncapture={unlockAudio}>
    <nav class="tabs" aria-label="Sections" style:--n={tabs.length}>
      <span class="mark" aria-hidden="true"><img src="/icon.svg" alt="" width="40" height="40" /></span>
      {#each tabs as tab (tab.id)}
        <button aria-current={ui.page === tab.id ? "page" : undefined} onclick={() => ui.go(tab.id)}>
          <Icon name={tab.icon} size={24} /><span>{tab.label}</span>
        </button>
      {/each}
    </nav>

    <section class="view" aria-label="The duck">
      <Stage visible={true} />
      <StageBar full={ui.page === "play"} />
    </section>

    <main class="page">
      {#if ui.page === "play"}<Play />
      {:else if ui.page === "moves"}<Moves />
      {:else if ui.page === "train"}<Train />
      {:else if ui.page === "duck" || link.boot?.onboard}<Duck />
      {:else}<Ai />{/if}
    </main>

    {#if !link.online}
      <p class="offline" role="status">Reconnecting to the app on the computer…</p>
    {/if}
  </div>

  {#if ui.proposal}<Proposal />{/if}

  <div class="notes" aria-live="polite">
    {#each link.notes as note (note.id)}
      <button class="note" data-kind={note.kind} onclick={() => link.dismiss(note.id)}>{note.text}</button>
    {/each}
  </div>
{/if}

<style>
  .gate { min-height: 100dvh; display: grid; place-content: center; justify-items: center; gap: 16px; padding: 24px; color: var(--snow); text-align: center; max-width: 440px; margin: 0 auto; }
  .hello { font-family: var(--display); font-variation-settings: "wdth" 82; font-weight: 750; font-size: 36px; letter-spacing: -0.02em; }
  .code { text-align: center; font-family: var(--display); font-size: 24px; letter-spacing: 0.12em; text-transform: uppercase; color: var(--ink); }

  /* Phone, upright: the duck on top, the page under it, the tabs at the thumb. */
  .shell {
    height: 100dvh; display: grid; background: var(--ice);
    grid-template: "view" var(--view-h, 44dvh) "page" 1fr "tabs" auto / 100%;
    position: relative; overflow: clip;
  }
  .shell[data-page="moves"], .shell[data-page="train"] { --view-h: 30dvh; }
  .shell.nostage { --view-h: 0px; }
  .shell.nostage .view { visibility: hidden; }
  .view { grid-area: view; position: relative; min-height: 0; overflow: hidden; }
  .page { grid-area: page; position: relative; min-height: 0; overflow-y: auto; overscroll-behavior: contain; -webkit-overflow-scrolling: touch; }
  .shell.nostage .page { padding-top: var(--safe-t); }

  .tabs {
    grid-area: tabs; display: grid; grid-template-columns: repeat(var(--n, 5), 1fr); background: var(--ink);
    padding: 6px calc(6px + var(--safe-r)) calc(6px + var(--safe-b)) calc(6px + var(--safe-l));
  }
  .mark { display: none; }
  .tabs button {
    display: grid; justify-items: center; gap: 2px; padding: 7px 0 5px; border-radius: 14px; color: #9fb3c6;
    font-family: var(--display); font-weight: 600; font-size: 12.5px;
  }
  .tabs button[aria-current="page"] { color: var(--ink); background: var(--beak); }

  .offline { position: absolute; left: 50%; top: calc(58px + var(--safe-t)); transform: translateX(-50%); background: var(--ink); color: var(--snow); padding: 8px 14px; border-radius: 999px; font-size: 14px; z-index: 6; white-space: nowrap; }

  .notes { position: fixed; left: 0; right: 0; bottom: calc(84px + var(--safe-b)); display: grid; justify-items: center; gap: 8px; z-index: 60; pointer-events: none; padding: 0 12px; }
  .note { pointer-events: auto; max-width: 520px; padding: 11px 16px; border-radius: 14px; background: var(--ink); color: var(--snow); font-size: 15px; line-height: 1.35; text-align: left; box-shadow: 0 10px 26px -10px rgb(18 35 58 / 0.7); }
  .note[data-kind="warn"] { background: #5b2a12; }
  .note[data-kind="done"] { background: #17523a; }

  /* Wide screens, and phones on their side: the duck takes the room, the page sits beside it. */
  @media (min-width: 880px), (orientation: landscape) and (max-height: 540px) {
    .shell, .shell[data-page="moves"], .shell[data-page="train"], .shell.nostage {
      grid-template: "tabs view page" 100dvh / auto minmax(0, 1fr) clamp(320px, 36vw, 460px);
    }
    .shell.nostage .view { visibility: visible; }
    .shell.nostage .page { padding-top: 0; }
    .tabs { grid-template-columns: none; grid-auto-rows: min-content; align-content: start; gap: 4px; padding: calc(10px + var(--safe-t)) 8px 10px calc(8px + var(--safe-l)); width: calc(84px + var(--safe-l)); }
    .mark { display: grid; place-items: center; padding: 4px 0 10px; }
    .tabs button { padding: 10px 0 8px; font-size: 13px; }
    .page { border-left: 1px solid var(--ice-3); padding-right: var(--safe-r); }
    .notes { bottom: 20px; }
  }
  @media (orientation: landscape) and (max-height: 540px) {
    .tabs { width: calc(66px + var(--safe-l)); }
    .mark { display: none; }
    .tabs button { padding: 6px 0 4px; font-size: 11.5px; }
  }
</style>
