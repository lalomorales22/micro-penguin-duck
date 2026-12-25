<script lang="ts">
  // Build a move step by step. Every change is tried on a simulated duck, so
  // the track beside the steps always shows what the move really does.
  import type { MoveReport } from "../../shared/moves/rollout.ts";
  import { LIMITS, moveSeconds, type Move, type MoveStep } from "../../shared/moves/schema.ts";
  import { link } from "../lib/link.svelte.ts";
  import { reportLine, seconds } from "../lib/track.ts";
  import { ui, type Draft } from "../lib/ui.svelte.ts";
  import Ask from "./Ask.svelte";
  import Icon from "./Icon.svelte";
  import StepEditor from "./StepEditor.svelte";
  import Track from "./Track.svelte";

  let { onplay }: { onplay: (move: Move) => void } = $props();

  const draft = $derived(ui.draft as Draft);
  const saved = $derived(link.moves.find((m) => m.id === draft.id && m.author !== "built-in"));
  const footwear = $derived(draft.footwear === "any" ? link.footwear : draft.footwear);
  const wheels = $derived(footwear === "wheels");
  const total = $derived(moveSeconds(draft));
  const mine = $derived(link.galleries.filter((g) => !g.locked));

  let open = $state(0);
  let report = $state<MoveReport | null>(null);
  let reportFor = $state("");
  let measuring = $state(false);
  let problem = $state("");
  let saving = $state(false);
  let leaving = $state(false);
  let run = 0;
  const first = JSON.stringify($state.snapshot(ui.draft));

  const key = $derived(`${footwear}|${JSON.stringify(draft.steps)}`);
  const current = $derived(report !== null && reportFor === key);
  const dirty = $derived(!saved || JSON.stringify(draft) !== first);

  function asMove(): Partial<Move> & { steps: MoveStep[] } {
    const snap = $state.snapshot(draft) as Draft;
    return { ...snap, name: snap.name.trim() || "Untitled move" };
  }

  // Try the move in the simulator a moment after the last change.
  $effect(() => {
    const wanted = key;
    const fw = footwear;
    const move = asMove();
    const mine = ++run;
    const timer = setTimeout(async () => {
      measuring = true;
      try {
        const result = await link.simulate(move, fw);
        if (mine !== run) return;
        report = result.report;
        reportFor = wanted;
        problem = "";
      } catch (error) {
        if (mine !== run) return;
        problem = (error as Error).message;
      } finally {
        if (mine === run) measuring = false;
      }
    }, 650);
    return () => clearTimeout(timer);
  });

  // Show the open step's pose on the duck itself while it is being shaped.
  function pose(step: MoveStep | undefined): void {
    if (link.state?.playing || link.state?.footwear === "wheels") return;
    link.send("look", { yaw: step?.head?.yaw ?? 0, pitch: step?.head?.pitch ?? 0, tilt: step?.head?.tilt ?? 0, neck: step?.head?.neck ?? 0 });
    link.send("lean", step?.body ? { lean: step.body.lean ?? 0, bow: step.body.bow ?? 0, height: step.body.height ?? 0 } : { off: true });
    link.send("beak", { open: step?.beak ?? 0 });
  }

  $effect(() => () => pose(undefined));

  function toggle(index: number): void {
    open = open === index ? -1 : index;
    pose(open >= 0 ? draft.steps[open] : undefined);
  }

  function add(step: MoveStep): void {
    if (draft.steps.length >= LIMITS.steps) return;
    draft.steps.push(step);
    open = draft.steps.length - 1;
    pose(step);
  }

  function shift(index: number, by: number): void {
    const to = index + by;
    if (to < 0 || to >= draft.steps.length) return;
    const [step] = draft.steps.splice(index, 1);
    draft.steps.splice(to, 0, step);
    open = to;
  }

  function copy(index: number): void {
    if (draft.steps.length >= LIMITS.steps) return;
    draft.steps.splice(index + 1, 0, structuredClone($state.snapshot(draft.steps[index]) as MoveStep));
    open = index + 1;
  }

  function remove(index: number): void {
    draft.steps.splice(index, 1);
    open = Math.min(open, draft.steps.length - 1);
  }

  function setFootwear(next: Draft["footwear"]): void {
    draft.footwear = next;
    if (next === "wheels") {
      // What a duck on wheels cannot do comes out of the steps.
      for (const step of draft.steps) {
        delete step.head;
        delete step.body;
        if (step.walk) delete step.walk.left;
      }
    }
  }

  async function save(): Promise<void> {
    saving = true;
    try {
      const move = await link.saveMove(asMove());
      link.note("done", `Saved “${move.name}”.`);
      ui.gallery = move.gallery;
      ui.draft = null;
    } catch (error) {
      link.note("warn", (error as Error).message);
    } finally {
      saving = false;
    }
  }

  function back(): void {
    if (dirty && !leaving) leaving = true;
    else ui.draft = null;
  }

  const ADD: { label: string; make: () => MoveStep; feet?: boolean }[] = [
    { label: "Forward", make: () => ({ seconds: 2, walk: { forward: 1 } }) },
    { label: "Back", make: () => ({ seconds: 2, walk: { forward: -1 } }) },
    { label: "Turn left", make: () => ({ seconds: 2, walk: { turn: 1 } }) },
    { label: "Turn right", make: () => ({ seconds: 2, walk: { turn: -1 } }) },
    { label: "Look", make: () => ({ seconds: 1, head: { yaw: 60 } }), feet: true },
    { label: "Kick", make: () => ({ seconds: 0.3, skill: "kick_left" }) },
    { label: "Quack", make: () => ({ seconds: 0.6, beak: 1, sound: "greet" }) },
    { label: "Pause", make: () => ({ seconds: 1 }) },
  ];
</script>

<div class="editor">
  <div class="spread bar">
    <button class="btn bare" onclick={back}><Icon name="back" size={18} />Moves</button>
    <button class="btn go" disabled={saving || total > LIMITS.totalSeconds} onclick={save}>Save move</button>
  </div>

  {#if leaving}
    <div class="notice spread">
      <span>Leave without saving this move?</span>
      <span class="line"><button class="btn small stop" onclick={() => (ui.draft = null)}>Discard</button><button class="btn small" onclick={() => (leaving = false)}>Keep editing</button></span>
    </div>
  {/if}

  <input class="field name" bind:value={draft.name} placeholder="Name this move" maxlength="48" aria-label="Name" />
  <input class="field" bind:value={draft.description} placeholder="What it does, in a few words" maxlength="240" aria-label="Description" />

  <div class="line who">
    <div class="seg" role="group" aria-label="Which duck it is for">
      <button aria-pressed={draft.footwear === "any"} onclick={() => setFootwear("any")}>Any duck</button>
      <button aria-pressed={draft.footwear === "feet"} onclick={() => setFootwear("feet")}><Icon name="foot" size={16} />Feet</button>
      <button aria-pressed={draft.footwear === "wheels"} onclick={() => setFootwear("wheels")}><Icon name="wheel" size={16} />Wheels</button>
    </div>
    {#if mine.length > 1}
      <select class="field gallery" bind:value={draft.gallery} aria-label="Gallery">
        {#each mine as gallery (gallery.id)}<option value={gallery.id}>{gallery.name}</option>{/each}
      </select>
    {/if}
  </div>

  <div class="result" class:stale={!current}>
    <div class="art"><Track report={report ?? undefined} {footwear} detail /></div>
    <div class="stack facts">
      {#if problem}
        <p class="notice bad">{problem}</p>
      {:else if report}
        <p class="num">{reportLine(report)} in {seconds(report.seconds)}.</p>
        <p class="small quiet">{measuring || !current ? "Trying your change in the simulator…" : `Measured on a simulated duck ${wheels ? "on wheels" : "on its feet"}.`}</p>
      {:else}
        <p class="small quiet">Trying it in the simulator…</p>
      {/if}
      <button class="btn small" onclick={() => onplay(asMove() as Move)}><Icon name="play" size={16} />Watch it</button>
    </div>
  </div>
  {#if current && report?.fell}<p class="notice bad">The simulated duck fell over doing this. Soften the step where it happens before a real duck tries it.</p>{/if}
  {#if current}{#each report?.warnings ?? [] as warning (warning)}<p class="notice">{warning}</p>{/each}{/if}
  {#if total > LIMITS.totalSeconds}<p class="notice bad">A move can last at most {LIMITS.totalSeconds} seconds — this one adds up to {Math.round(total)}.</p>{/if}

  <ol class="steps">
    {#each draft.steps as _, i (i)}
      <StepEditor
        bind:step={draft.steps[i]}
        index={i}
        count={draft.steps.length}
        {wheels}
        feetOnly={draft.footwear === "feet"}
        result={current ? report?.steps[i] : undefined}
        open={open === i}
        ontoggle={() => toggle(i)}
        onshift={(by) => shift(i, by)}
        oncopy={() => copy(i)}
        onremove={() => remove(i)}
        onchange={() => pose(draft.steps[i])}
      />
    {/each}
  </ol>

  <div class="add" role="group" aria-label="Add a step">
    <span class="small quiet">Add</span>
    {#each ADD.filter((a) => !(a.feet && wheels)) as item (item.label)}
      <button class="btn small" disabled={draft.steps.length >= LIMITS.steps} onclick={() => add(item.make())}><Icon name="plus" size={15} />{item.label}</button>
    {/each}
  </div>

  {#if link.settings?.ai.provider !== "off"}
    <Ask base={asMove() as Move} placeholder="Or say what to change…" />
  {/if}
</div>

<style>
  .editor { display: grid; gap: 10px; padding: 8px 14px 24px; align-content: start; }
  .bar { position: sticky; top: 0; z-index: 3; background: var(--ice); margin: 0 -14px; padding: 6px 14px; }
  .name { font-family: var(--display); font-weight: 650; font-size: 19px; }
  .who { justify-content: space-between; }
  .gallery { width: auto; min-height: 42px; padding-top: 6px; padding-bottom: 6px; }
  .result { display: grid; grid-template-columns: 124px 1fr; gap: 12px; align-items: center; background: var(--snow); border-radius: 16px; padding: 8px; }
  .result.stale .art { opacity: 0.55; }
  .facts { gap: 6px; justify-items: start; }
  .steps { margin: 0; padding: 0; display: grid; gap: 6px; }
  .add { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
</style>
