<script lang="ts">
  // Brains: the networks that move the duck. The official ones, and yours:
  // try yours in the simulator, and send them to a duck.
  import type { PolicyInfo } from "../../../server/train/policies.ts";
  import Icon from "../../components/Icon.svelte";
  import { link, sentence } from "../../lib/link.svelte.ts";
  import { ui } from "../../lib/ui.svelte.ts";
  import Hub from "./Hub.svelte";
  import OnDuck from "./OnDuck.svelte";

  const shelf = $derived(link.brains);
  const mine = $derived(shelf?.policies.filter((p) => p.source === "mine") ?? []);
  const official = $derived(shelf?.policies.filter((p) => p.source === "official") ?? []);
  const onStage = $derived(link.duck?.onStage ?? null);
  const companion = $derived(link.settings?.companion ?? null);

  const DUCK = { walk: "Feet", roller: "Wheels" } as const;
  const forDuck = (p: PolicyInfo): string => (p.mode ? DUCK[p.mode] : "Feet and wheels");
  const isSkill = (p: PolicyInfo): boolean => p.slot === "skill" || p.slot === null;
  /** How long it runs, in words: a pose is held, anything else runs. */
  const length = (p: PolicyInfo): string => (p.durationS ? (p.holds ? `, holds for ${p.durationS} s` : `, runs ${p.durationS} s`) : "");
  const TRIED = { good: "Went well", poor: "Worth knowing", untried: "Not tried" } as const;

  // ---- adding one ----
  let picker = $state<HTMLInputElement | null>(null);
  let file = $state<File | null>(null);
  let name = $state("");
  let mode = $state("");
  let seconds = $state("");
  let adding = $state(false);
  let problem = $state("");

  async function add(): Promise<void> {
    if (!file) return;
    adding = true;
    problem = "";
    try {
      const added = await link.addBrain(file, { name: name.trim() || undefined, mode: mode || undefined, duration: seconds.trim() || undefined });
      link.note("done", `“${added.name}” is on your shelf: ${added.role.toLowerCase()}.`);
      file = null;
      name = "";
      seconds = "";
      if (picker) picker.value = "";
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      adding = false;
    }
  }

  // ---- doing things with one ----
  let busy = $state("");
  let said = $state<Record<string, { good: boolean; text: string }>>({});
  const say = (id: string, good: boolean, text: string): void => {
    said = { ...said, [id]: { good, text } };
  };

  async function work(id: string, what: string, job: () => Promise<void>): Promise<void> {
    busy = `${what}:${id}`;
    try {
      await job();
    } catch (error) {
      say(id, false, (error as Error).message);
    } finally {
      busy = "";
    }
  }

  const use = (p: PolicyInfo, on: boolean): Promise<void> =>
    work(p.id, "use", async () => {
      await link.useBrain(p.id, on);
      say(p.id, true, on ? "The simulated duck is running it now. Drive it on Play." : "The simulated duck is back on the official one.");
    });

  const send = (p: PolicyInfo, to: "stage" | "companion"): Promise<void> =>
    work(p.id, `send-${to}`, async () => {
      const { result } = await link.sendBrain(p.id, to);
      const where = to === "stage" ? (onStage?.name ?? "the duck") : (companion?.host ?? "the duck");
      if (!result.ok) return say(p.id, false, `${where} did not take it: ${sentence(result.reason)}`);
      say(p.id, true, isSkill(p) ? `${where} has it. Its button is on that duck's Play page.` : `${where} is running it. It stays until you take it off again.`);
    });

  const remove = (p: PolicyInfo): Promise<void> =>
    work(p.id, "remove", async () => {
      await link.removeBrain(p.id);
    });

  async function tryIt(p: PolicyInfo): Promise<void> {
    ui.go("play");
    await link.whenReady(8000);
    await link.skill(p.name);
  }

  // A long shelf pushes the Hugging Face box far down the page: a link at the top goes to it.
  let hubBox = $state<HTMLElement | null>(null);
  function toHub(): void {
    hubBox?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    hubBox?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  }
</script>

<div class="brains">
  <p class="lede">A brain is a small neural network. Fifty times a second it reads what the duck feels and decides what its fifteen motors do. The duck comes with one for each job; here you add your own, try them on the simulated duck, and send them to a real one.</p>

  <section class="panel stack">
    <div class="spread">
      <h2>Yours</h2>
      {#if mine.length > 0}<button class="btn small bare" onclick={toHub}>Get one from Hugging Face</button>{/if}
    </div>
    {#if mine.length === 0}
      <p class="notice plain">Nothing here yet. Get one that somebody shared on Hugging Face (below), make one with “Teach a skill”, or add a network file (.onnx) you trained elsewhere.</p>
    {:else}
      <ul class="list">
        {#each mine as p (p.id)}
          {@const inUse = shelf?.inUse.includes(p.id) ?? false}
          <li class="brain">
            <div class="head">
              <strong class="name" data-name={p.name}>{p.name}</strong>
              {#if inUse}<span class="badge ai">In the simulator</span>{/if}
              {#if p.memory}<span class="badge" title="It remembers what it was doing from one moment to the next.">Has a memory</span>{/if}
            </div>
            <p class="what">{p.role}</p>
            <p class="small quiet">{forDuck(p)}{length(p)}. Takes {p.obs} numbers in and gives {p.actions} out.{p.description ? ` ${p.description}` : ""}</p>
            {#if p.trial}
              <p class="small tried"><span class="badge" class:ai={p.trial.went === "good"} class:warn={p.trial.went === "poor"}>{TRIED[p.trial.went]}</span> {p.trial.text}</p>
            {/if}
            {#if p.origin}
              <p class="small quiet">From <a href={`https://huggingface.co/${p.origin.repo}`} target="_blank" rel="noopener noreferrer">{p.origin.repo}</a> on Hugging Face. {p.origin.license ? `Licence: ${p.origin.license}.` : "It states no licence, so ask its author before you share it on."}</p>
            {/if}
            <div class="line">
              {#if isSkill(p)}
                <button class="btn small" disabled={busy !== ""} onclick={() => tryIt(p)}><Icon name="play" size={15} />Try it</button>
              {:else}
                <button class="btn small" class:on={inUse} aria-pressed={inUse} disabled={busy !== ""} onclick={() => use(p, !inUse)}>{busy === `use:${p.id}` ? "Loading…" : inUse ? "Stop using it" : "Use in the simulator"}</button>
              {/if}
              {#if onStage}
                <button class="btn small" disabled={busy !== ""} onclick={() => send(p, "stage")}>{busy === `send-stage:${p.id}` ? "Sending…" : `Send to ${onStage.name}`}</button>
              {/if}
              {#if companion}
                <button class="btn small" disabled={busy !== ""} onclick={() => send(p, "companion")}>{busy === `send-companion:${p.id}` ? "Sending…" : `Send to ${companion.host}`}</button>
              {/if}
              <button class="btn small bare" disabled={busy !== ""} onclick={() => remove(p)}>Remove</button>
            </div>
            {#if said[p.id]}<p class="notice" class:good={said[p.id].good} class:bad={!said[p.id].good}>{said[p.id].text}</p>{/if}
          </li>
        {/each}
      </ul>
      {#if !onStage && !companion}
        <p class="small quiet">To send one to a duck: put the practice duck on stage to rehearse, or put the app on your duck (Duck page). Both add a Send button here.</p>
      {/if}
    {/if}
  </section>

  <OnDuck />

  <div bind:this={hubBox}><Hub /></div>

  <section class="panel stack">
    <h2>Add a network file</h2>
    <input bind:this={picker} class="field" type="file" accept=".onnx" aria-label="Network file" onchange={(e) => (file = e.currentTarget.files?.[0] ?? null)} />
    {#if file}
      <div class="about">
        <label class="row">Name<input class="field" bind:value={name} placeholder="my_kick" autocapitalize="off" spellcheck="false" /></label>
        <label class="row">For<select class="field" bind:value={mode}><option value="">What the file says</option><option value="walk">Feet</option><option value="roller">Wheels</option></select></label>
        <label class="row">Runs for<span class="unit"><input class="field" bind:value={seconds} inputmode="decimal" placeholder="auto" />s</span></label>
      </div>
      <p class="small quiet">All three are optional. A network exported by “Teach a skill” says what it is; for any other file the app takes it as a one-shot skill, and the name is what its button will say.</p>
      <div class="line"><button class="btn firm" disabled={adding} onclick={add}>{adding ? "Checking it…" : "Add to my shelf"}</button></div>
    {/if}
    {#if problem}<p class="notice bad">{problem}</p>{/if}
  </section>

  <details class="panel own">
    <summary><h2>The duck's own ({official.length})</h2></summary>
    <ul class="list">
      {#each official as p (p.id)}
        <li>
          <strong>{p.role}</strong>
          <p class="small quiet">{p.file}, {forDuck(p).toLowerCase()}.{p.description ? ` ${p.description}` : ""}</p>
        </li>
      {/each}
    </ul>
    <p class="small quiet">These are Pollen Robotics' networks, the same files the real duck runs. They are what the simulated duck walks, sits and kicks with.</p>
  </details>
</div>

<style>
  .brains { display: grid; gap: 14px; }
  .lede { color: var(--ink-2); line-height: 1.45; }
  h2 { font-size: 20px; margin: 0; }
  .list { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px; }
  .brain { display: grid; gap: 6px; padding-bottom: 14px; border-bottom: 1px solid var(--ice-2); }
  .brain:last-child { border-bottom: 0; padding-bottom: 0; }
  .head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .name { font-family: var(--display); font-size: 18px; overflow-wrap: anywhere; }
  .what { margin: 0; }
  .tried { color: var(--ink-2); }
  .tried .badge { margin-right: 4px; }
  .brain a { color: var(--sea-deep); }
  p { margin: 0; }
  .about { display: grid; grid-template-columns: 1.4fr 1.3fr 1fr; gap: 8px; }
  .unit { display: flex; align-items: center; gap: 6px; }
  .unit .field { min-width: 0; }
  .own summary { cursor: pointer; list-style: none; display: flex; align-items: center; gap: 8px; }
  .own summary::-webkit-details-marker { display: none; }
  .own summary::after { content: ""; width: 9px; height: 9px; border-right: 2.5px solid var(--ink-2); border-bottom: 2.5px solid var(--ink-2); transform: rotate(45deg); margin-left: auto; transition: transform 0.15s ease; }
  .own[open] summary::after { transform: rotate(225deg); }
  .own[open] summary { margin-bottom: 12px; }
  .own .list { gap: 10px; margin-bottom: 10px; }
  @media (max-width: 460px) { .about { grid-template-columns: 1fr 1fr; } }
</style>
