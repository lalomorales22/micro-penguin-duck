<script lang="ts">
  // Your moves. Each one is drawn as the track it leaves on the ice, measured
  // in the simulator: what you see on the tile is where the duck really goes.
  import Ask from "../components/Ask.svelte";
  import Editor from "../components/Editor.svelte";
  import Icon from "../components/Icon.svelte";
  import MoveSheet from "../components/MoveSheet.svelte";
  import MoveTile from "../components/MoveTile.svelte";
  import type { Move } from "../../shared/moves/schema.ts";
  import { api } from "../lib/api.ts";
  import { link } from "../lib/link.svelte.ts";
  import { unlockAudio } from "../lib/sounds.ts";
  import { ui } from "../lib/ui.svelte.ts";

  const gallery = $derived(link.galleries.find((g) => g.id === ui.gallery));
  const shown = $derived(ui.gallery === "all" || !gallery ? link.moves : link.moves.filter((m) => m.gallery === ui.gallery));
  const opened = $derived(ui.open ? link.moves.find((m) => m.id === ui.open) : undefined);
  const count = (id: string): number => link.moves.filter((m) => m.gallery === id).length;

  let naming = $state<"new" | "rename" | null>(null);
  let name = $state("");
  let removing = $state(false);
  let more = $state(false);
  let picker = $state<HTMLInputElement | null>(null);

  function play(move: Move): void {
    unlockAudio();
    ui.open = null;
    void link.perform(move);
  }

  async function submitName(event: Event): Promise<void> {
    event.preventDefault();
    try {
      if (naming === "new") ui.gallery = (await link.addGallery(name)).id;
      else if (gallery) await link.renameGallery(gallery.id, name);
      naming = null;
      name = "";
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    }
  }

  async function removeGallery(): Promise<void> {
    if (!gallery) return;
    try {
      await link.deleteGallery(gallery.id);
      link.note("done", `Deleted the gallery “${gallery.name}”. Its moves are in My moves.`);
      ui.gallery = "mine";
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    }
    removing = false;
  }

  async function importFile(): Promise<void> {
    const file = picker?.files?.[0];
    if (picker) picker.value = "";
    if (!file) return;
    try {
      const data = JSON.parse(await file.text()) as { moves?: unknown[] } | unknown[];
      const body = Array.isArray(data) ? { moves: data } : "steps" in (data as object) ? { moves: [data] } : data;
      const result = await api<{ added: number; skipped: string[] }>("POST", "/api/import", body);
      link.note(result.added ? "done" : "warn", `${result.added} move${result.added === 1 ? "" : "s"} added${result.skipped.length ? `, ${result.skipped.length} could not be read` : ""}.`);
    } catch (problem) {
      link.note("warn", problem instanceof SyntaxError ? "That file is not a moves file." : (problem as Error).message);
    }
    more = false;
  }

  function fresh(): void {
    ui.edit({ name: "", steps: [{ seconds: 2, walk: { forward: 1 } }], gallery: gallery && !gallery.locked ? gallery.id : "mine" });
  }
</script>

{#if ui.draft}
  <Editor onplay={play} />
{:else}
  <div class="moves">
    {#if !link.boot?.onboard}<Ask />{/if}

    <div class="galleries" role="tablist" aria-label="Galleries">
      <button role="tab" aria-selected={ui.gallery === "all"} onclick={() => (ui.gallery = "all")}>All<span class="num">{link.moves.length}</span></button>
      {#each link.galleries as g (g.id)}
        <button role="tab" aria-selected={ui.gallery === g.id} onclick={() => (ui.gallery = g.id)}>{g.name}<span class="num">{count(g.id)}</span></button>
      {/each}
      <button class="new" onclick={() => { naming = "new"; name = ""; }} aria-label="New gallery"><Icon name="plus" size={18} />Gallery</button>
    </div>

    {#if naming}
      <form class="line namer" onsubmit={submitName}>
        <!-- svelte-ignore a11y_autofocus -->
        <input class="field grow" bind:value={name} placeholder={naming === "new" ? "Name the new gallery — Party tricks, Football…" : "New name"} maxlength="40" autofocus aria-label="Gallery name" />
        <button class="btn firm" disabled={!name.trim()}>{naming === "new" ? "Add gallery" : "Rename"}</button>
        <button type="button" class="btn" onclick={() => (naming = null)}>Cancel</button>
      </form>
    {/if}

    <div class="spread tools">
      <button class="btn firm small" onclick={fresh}><Icon name="plus" size={16} />New move</button>
      <span class="line">
        {#if gallery && !gallery.locked && gallery.id !== "mine"}
          {#if removing}
            <button class="btn small stop" onclick={removeGallery}>Delete gallery</button>
            <button class="btn small" onclick={() => (removing = false)}>Keep</button>
          {:else}
            <button class="btn small bare" onclick={() => { naming = "rename"; name = gallery.name; }}>Rename</button>
            <button class="btn small bare" onclick={() => (removing = true)}>Delete gallery</button>
          {/if}
        {/if}
        <span class="menu-holder">
          <button class="btn small round bare" aria-label="Import and export" aria-expanded={more} onclick={() => (more = !more)}><Icon name="more" /></button>
          {#if more}
            <div class="menu" role="menu">
              <a role="menuitem" href="/api/export" download="micro-penguin-duck-moves.json" onclick={() => (more = false)}><Icon name="download" size={18} />Save all my moves to a file</a>
              <button role="menuitem" onclick={() => picker?.click()}><Icon name="upload" size={18} />Add moves from a file</button>
            </div>
          {/if}
        </span>
      </span>
    </div>
    <input bind:this={picker} type="file" accept="application/json,.json" hidden onchange={importFile} />

    {#if shown.length === 0}
      <div class="empty">
        <p>Nothing in {gallery?.name ?? "this gallery"} yet.</p>
        <p class="small quiet">{link.boot?.onboard ? "Send your moves here from the app on your computer, press Record on the Play page and drive, or build one step by step." : "Ask for a move in the box above, press Record on the Play page and drive, or build one step by step."}</p>
        <button class="btn go" onclick={fresh}><Icon name="plus" size={18} />New move</button>
      </div>
    {:else}
      <div class="grid">
        {#each shown as move (move.id)}
          <MoveTile {move} onopen={() => (ui.open = move.id)} onplay={() => play(move)} />
        {/each}
      </div>
    {/if}
  </div>

  {#if opened}<MoveSheet move={opened} onplay={play} />{/if}
{/if}

<style>
  .moves { display: grid; gap: 12px; padding: 12px 14px 24px; align-content: start; }
  .galleries { display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; margin: 0 -14px; padding: 2px 14px; }
  .galleries::-webkit-scrollbar { display: none; }
  .galleries button {
    flex: none; display: inline-flex; align-items: center; gap: 7px; min-height: 40px; padding: 0 14px; border-radius: 999px;
    font-family: var(--display); font-weight: 620; font-size: 15px; color: var(--ink-2); box-shadow: inset 0 0 0 1.5px var(--ice-3);
  }
  .galleries button span { font-size: 12.5px; color: var(--ink-3); font-family: var(--text); }
  .galleries button[aria-selected="true"] { background: var(--ink); color: var(--snow); box-shadow: none; }
  .galleries button[aria-selected="true"] span { color: #a9bccd; }
  .galleries .new { box-shadow: none; color: var(--sea-deep); padding: 0 10px; }
  .namer .btn { min-height: 46px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 10px; }
  .empty { display: grid; gap: 10px; justify-items: start; padding: 22px 18px; background: var(--snow); border-radius: var(--r-panel); }
  .menu-holder { position: relative; }
  .menu { position: absolute; right: 0; top: calc(100% + 4px); min-width: 250px; background: var(--snow); border-radius: 14px; padding: 6px; box-shadow: 0 12px 30px -10px rgb(18 35 58 / 0.5); display: grid; z-index: 5; }
  .menu a, .menu button { display: flex; align-items: center; gap: 10px; text-align: left; padding: 11px 12px; border-radius: 9px; font-size: 15px; color: var(--ink); text-decoration: none; }
  .menu a:hover, .menu button:hover { background: var(--ice); }
</style>
