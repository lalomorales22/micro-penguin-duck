<script lang="ts">
  // Teach a skill: reinforcement learning with Pollen's own trainer. Thousands
  // of simulated ducks try, fall and try again; a new brain comes out.
  import type { RlJob, RlRun, RlTask } from "../../../server/train/rl.ts";
  import Icon from "../../components/Icon.svelte";
  import { link } from "../../lib/link.svelte.ts";

  const rl = $derived(link.rl);
  const setup = $derived(rl?.setup ?? null);
  const running = $derived(rl?.jobs.find((job) => job.state === "running") ?? null);
  const last = $derived(rl?.jobs.find((job) => job.state !== "running") ?? null);

  let loading = $state(true);
  let problem = $state("");
  let taskId = $state("Mjlab-BallKickLeft-Flat-MicroDuck");
  let cloud = $state<{ command: string; notes: string[] } | null>(null);
  let copied = $state(false);

  $effect(() => {
    link.loadRl().catch((error: Error) => (problem = error.message)).finally(() => (loading = false));
  });

  const tasks = $derived(setup?.tasks ?? []);
  const task = $derived<RlTask | undefined>(tasks.find((t) => t.id === taskId) ?? tasks[0]);
  const byDuck = $derived([
    { label: "On feet", tasks: tasks.filter((t) => t.mode === "walk") },
    { label: "On wheels", tasks: tasks.filter((t) => t.mode === "roller") },
  ]);
  const labelOf = (id: string | null): string => tasks.find((t) => t.id === id)?.label ?? id ?? "";

  async function start(what: "install" | "smoke" | "train" | "export", body: { task?: string; run?: string } = {}): Promise<void> {
    problem = "";
    try {
      await link.rlStart(what, body);
    } catch (error) {
      problem = (error as Error).message;
    }
  }

  async function showCloud(): Promise<void> {
    if (!task) return;
    problem = "";
    copied = false;
    try {
      cloud = await link.rlCloud(task.id);
    } catch (error) {
      problem = (error as Error).message;
    }
  }

  async function copy(): Promise<void> {
    if (!cloud) return;
    await navigator.clipboard.writeText(cloud.command).catch(() => undefined);
    copied = true;
  }

  const WHAT: Record<RlJob["kind"], string> = { install: "Installing the trainer", smoke: "Trying the pipeline", train: "Training", export: "Making a brain from the run" };
  const ENDED: Record<Exclude<RlJob["state"], "running">, string> = { done: "finished", failed: "failed", stopped: "was stopped" };
  const progress = (job: RlJob): number | null => (job.iteration !== null && job.iterations ? Math.min(1, (job.iteration + 1) / job.iterations) : null);
  const when = (iso: string): string => new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const runName = (run: RlRun): string => run.path.split("/").at(-1) ?? run.path;
</script>

<div class="teach">
  <p class="lede">This is reinforcement learning. Thousands of simulated ducks try the skill at once, each attempt gets a score, and a neural network slowly learns what earns a better one. It runs Pollen Robotics' own trainer, microduck_rl, the one the duck's official brains came from.</p>

  {#if loading}
    <p class="notice plain">Looking for the trainer…</p>
  {:else if !setup}
    <p class="notice bad">{problem || "The trainer could not be looked up."}</p>
  {:else}
    {#if !setup.repoFound || !setup.uv || setup.canTrainHere === "no"}
      <section class="panel stack">
        <h2>Before it can run</h2>
        {#each setup.problems as line (line)}<p class="notice">{line}</p>{/each}
        <div class="line"><button class="btn" onclick={() => link.loadRl()}>Look again</button></div>
      </section>
    {:else if !setup.ready && !running}
      <section class="panel stack">
        <h2>Install the trainer</h2>
        <p>{setup.problems[0] ?? "The training environment is not installed yet."}</p>
        <p class="small quiet">It goes in a folder of its own inside this app's data. Your microduck_rl folder is not changed.</p>
        <div class="line"><button class="btn firm" onclick={() => start("install")}>Install</button></div>
      </section>
    {/if}

    {#if running}
      <section class="panel stack job" aria-live="polite">
        <div class="spread">
          <h2>{WHAT[running.kind]}…</h2>
          <button class="btn small stop" onclick={() => link.rlStop(running.id)}><Icon name="stop" size={15} />Stop</button>
        </div>
        {#if running.task}<p class="small quiet">{labelOf(running.task)}</p>{/if}
        {#if progress(running) !== null}
          <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round((progress(running) ?? 0) * 100)} aria-label="Rounds done">
            <span style:width="{(progress(running) ?? 0) * 100}%"></span>
          </div>
          <p class="small">Round {(running.iteration ?? 0) + 1} of {running.iterations}{running.reward !== null ? `, score ${running.reward.toFixed(2)}` : ""}</p>
        {:else if running.kind === "smoke" || running.kind === "train"}
          <p class="small quiet">Getting ready. The first run is quiet for most of a minute while the physics is compiled.</p>
        {/if}
        {#if running.log.length}<pre class="log">{running.log.slice(-6).join("\n")}</pre>{/if}
      </section>
    {:else if last && (last.state === "failed" || last.kind !== "install")}
      <section class="panel stack">
        <p class="notice" class:good={last.state === "done"} class:bad={last.state === "failed"}>
          {WHAT[last.kind]} {ENDED[last.state as Exclude<RlJob["state"], "running">]}{last.task ? ` (${labelOf(last.task)})` : ""}.
          {#if last.error}{last.error}{/if}
          {#if last.state === "done" && last.kind === "export"}The new brain is on your shelf, under Brains.{/if}
          {#if last.state === "done" && last.kind === "smoke"}The pipeline works. Its network had five rounds of practice, so it knows nothing yet: it is here to prove the path from training to duck.{/if}
        </p>
        {#if last.state === "failed" && last.log.length}<pre class="log bad">{last.log.slice(-8).join("\n")}</pre>{/if}
      </section>
    {/if}

    {#if setup.ready}
      <section class="panel stack">
        <h2>What should it learn?</h2>
        <label class="row">Skill
          <select class="field" bind:value={taskId}>
            {#each byDuck as group (group.label)}
              {#if group.tasks.length}
                <optgroup label={group.label}>
                  {#each group.tasks as t (t.id)}<option value={t.id}>{t.label}</option>{/each}
                </optgroup>
              {/if}
            {/each}
          </select>
        </label>
        {#if task}
          <p>{task.about}</p>
          <p class="small quiet">{task.produces ? `The duck's own brain for this is ${task.produces}.` : "The duck does not ship with a brain for this one."}</p>
        {/if}

        <p class="notice" class:good={setup.canTrainHere === "yes"} class:plain={setup.canTrainHere !== "yes"}>{setup.why}</p>

        <div class="line">
          {#if setup.canTrainHere === "yes"}
            <button class="btn go" disabled={!!running || !task} onclick={() => task && start("train", { task: task.id })}><Icon name="learn" size={18} />Train</button>
          {/if}
          <button class="btn" class:firm={setup.canTrainHere !== "yes"} disabled={!!running || !task} onclick={() => task && start("smoke", { task: task.id })}>Try the pipeline</button>
          <button class="btn" disabled={!task} onclick={showCloud}>Train on rented GPUs</button>
        </div>
        <p class="small quiet">“Try the pipeline” trains for five rounds with 64 ducks, about two minutes on this computer. It proves everything works from training to a brain on your shelf; the brain itself is untrained. Close other heavy apps first: it uses about a gigabyte of memory.</p>
        {#if problem}<p class="notice bad">{problem}</p>{/if}

        {#if cloud}
          <div class="cloud stack">
            <h3>A full run on Hugging Face's GPUs</h3>
            <p>This app never starts it: it costs money. Copy the command and run it in a terminal yourself, after reading what it does.</p>
            <pre class="log">{cloud.command}</pre>
            <div class="line"><button class="btn small" onclick={copy}>{copied ? "Copied" : "Copy the command"}</button></div>
            <ul class="notes">{#each cloud.notes as note (note)}<li>{note}</li>{/each}</ul>
          </div>
        {/if}
      </section>

      <section class="panel stack">
        <h2>Finished runs</h2>
        {#if !rl?.runs.length}
          <p class="small quiet">None yet. A run appears here once it has saved a checkpoint.</p>
        {:else}
          <ul class="list">
            {#each rl.runs as run (run.path)}
              <li class="spread">
                <span class="grow run">
                  <strong>{labelOf(run.task) || "A run this app did not start"}</strong>
                  <span class="small quiet">{when(run.when)}, {run.checkpoints.length} checkpoint{run.checkpoints.length === 1 ? "" : "s"}</span>
                  <span class="small quiet">{runName(run)}</span>
                </span>
                <button class="btn small" disabled={!!running} onclick={() => start("export", { run: run.path, task: run.task ?? task?.id })}>Make a brain</button>
              </li>
            {/each}
          </ul>
          <p class="small quiet">“Make a brain” turns the run's last checkpoint into a network file and puts it on your shelf.</p>
        {/if}
      </section>
    {/if}
  {/if}
</div>

<style>
  .teach { display: grid; gap: 14px; }
  .lede { color: var(--ink-2); line-height: 1.45; }
  h2 { font-size: 20px; margin: 0; }
  h3 { font-size: 17px; margin: 0; font-family: var(--display); }
  p { margin: 0; line-height: 1.45; }
  .bar { height: 12px; border-radius: 999px; background: var(--ice-2); overflow: hidden; }
  .bar span { display: block; height: 100%; background: var(--sea); border-radius: 999px; transition: width 0.4s ease; }
  .log { margin: 0; padding: 10px 12px; border-radius: 10px; background: var(--ink); color: #dbe9f0; font: 12.5px/1.45 ui-monospace, "SF Mono", Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 12em; overflow: auto; }
  .log.bad { background: #5c1a1d; }
  .cloud { border-top: 1px solid var(--ice-2); padding-top: 14px; }
  .notes { margin: 0; padding-left: 18px; display: grid; gap: 6px; font-size: 14px; line-height: 1.4; color: var(--ink-2); }
  .list { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
  .list .small { overflow-wrap: anywhere; }
  .run { display: grid; gap: 2px; }
</style>
