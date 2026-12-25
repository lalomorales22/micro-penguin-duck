<script lang="ts">
  // Getting a network from Hugging Face: look for one by a word, or paste a
  // repo's name. The app reads what the repo says about itself, downloads the
  // network, tries it on a simulated duck and puts it on the shelf. When the
  // repo leaves something open (which file, what it is for), it asks here.
  import type { HubAsk } from "../../../server/train/hub.ts";
  import type { PolicyInfo } from "../../../server/train/policies.ts";
  import type { HubFound } from "../../../server/train/routes.ts";
  import Icon from "../../components/Icon.svelte";
  import { link } from "../../lib/link.svelte.ts";
  import { ui } from "../../lib/ui.svelte.ts";

  type Kind = "skill" | "walk" | "pose";
  const KIND: Record<Kind, { label: string; about: string }> = {
    skill: { label: "A trick", about: "It does its thing once and stops by itself. You press its button on Play." },
    walk: { label: "A way of moving", about: "It takes over the walking: the stick steers it. You switch it on from your shelf." },
    pose: { label: "A pose", about: "It holds something, like standing on one foot, until its time is up. You press its button on Play." },
  };

  let words = $state("");
  const isRepo = $derived(/^(https?:\/\/)?(www\.)?(huggingface\.co|hf\.co)\//i.test(words.trim()) || /^[^\s/@:]+\/[^\s/@:]+([@:]\S+)?$/.test(words.trim()));

  // ---- looking ----
  let finding = $state(false);
  let found = $state<HubFound | null>(null);
  let lookProblem = $state("");

  async function find(query: string): Promise<void> {
    finding = true;
    lookProblem = "";
    try {
      found = await link.findOnHub(query);
    } catch (error) {
      lookProblem = (error as Error).message;
    } finally {
      finding = false;
    }
  }

  // ---- getting one ----
  /** The repo being fetched, asked about or just added, and where on the page that shows. */
  let current = $state<{ repo: string; typed: boolean } | null>(null);
  let getting = $state(false);
  let problem = $state("");
  let ask = $state<HubAsk | null>(null);
  let added = $state<{ info: PolicyInfo; assumed: string[] } | null>(null);
  // Answers to what a repo leaves open.
  let kind = $state<Kind>("skill");
  let seconds = $state("3");
  let hold = $state("5");
  let feed = $state(["0", "0", "0"]);
  let wheels = $state(false);
  let callIt = $state("");

  type Request = Parameters<typeof link.getFromHub>[0];

  async function get(request: Request, typed: boolean): Promise<void> {
    // A question about another repo is dropped; an answer that is refused keeps its question on the page.
    if (ask && ask.repo.toLowerCase() !== request.repo.toLowerCase()) ask = null;
    current = { repo: ask?.repo ?? request.repo, typed };
    getting = true;
    problem = "";
    added = null;
    try {
      const answer = await link.getFromHub(request);
      if ("ask" in answer) {
        current = { repo: answer.ask.repo, typed };
        // The same question again (half an answer) keeps what was typed; a new one starts from what its page suggests.
        const same = ask?.path !== undefined && ask.repo === answer.ask.repo && ask.path === answer.ask.path;
        if (!same) {
          if (answer.ask.what) kind = answer.ask.what.suggest;
          else if (answer.ask.hold) kind = "pose";
          else kind = "skill";
          seconds = String(answer.ask.seconds ?? 3);
          hold = String(answer.ask.hold?.seconds ?? 5);
          feed = (answer.ask.hold?.command ?? [0, 0, 0]).map(String);
          wheels = answer.ask.mode === "roller";
          callIt = "";
        }
        ask = answer.ask;
      } else {
        ask = null;
        added = { info: answer.added, assumed: answer.assumed };
        if (typed) words = "";
      }
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      getting = false;
    }
  }

  function go(): void {
    const text = words.trim();
    if (isRepo) void get({ repo: text }, true);
    else void find(text);
  }

  /** Send the answers to what the repo left open. */
  function answer(): void {
    if (!ask?.path || !current) return;
    const request: Request = { repo: ask.repo, path: ask.path };
    if (ask.what) request.job = kind;
    if (kind === "pose" && ask.hold) {
      request.seconds = Number(hold);
      request.command = feed.map(Number);
    } else if (kind === "skill" && ask.seconds !== undefined) request.seconds = Number(seconds);
    if (kind === "walk" && ask.what) request.mode = wheels ? "roller" : "walk";
    if (kind !== "walk" && callIt.trim()) request.name = callIt.trim();
    void get(request, current.typed);
  }

  const cancel = (): void => {
    ask = null;
    current = null;
    problem = "";
  };

  async function tryIt(p: PolicyInfo): Promise<void> {
    ui.go("play");
    await link.whenReady(8000);
    await link.skill(p.name);
  }

  let switching = $state(false);
  async function use(p: PolicyInfo): Promise<void> {
    switching = true;
    try {
      await link.useBrain(p.id, true);
      link.note("done", `The simulated duck is running “${p.name}” now. Drive it on Play.`);
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      switching = false;
    }
  }

  const size = (bytes: number | null): string => (bytes === null ? "" : bytes < 1e6 ? `${Math.round(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`);
  const page = (repo: string): string => `https://huggingface.co/${repo}`;
  const inUse = (p: PolicyInfo): boolean => link.brains?.inUse.includes(p.id) ?? false;
</script>

{#snippet status(repo: string)}
  {#if current?.repo.toLowerCase() === repo.toLowerCase()}
    <div class="status" aria-live="polite">
      {#if getting}
        <p class="notice plain">Reading what {repo} says about itself, downloading its network and trying it on a simulated duck…</p>
      {:else if added}
        {@const p = added.info}
        <div class="notice" class:good={p.trial?.went === "good"}>
          <p><strong>“{p.name}” is on your shelf</strong>: {p.role.toLowerCase()}{p.mode === "roller" ? ", for a duck on wheels" : ""}.</p>
          {#if p.trial}<p>{p.trial.text}</p>{/if}
          {#each added.assumed as line (line)}<p>{line}</p>{/each}
        </div>
        <div class="line">
          {#if p.canBeSkill}
            <button class="btn small go" onclick={() => tryIt(p)}><Icon name="play" size={15} />Try it on Play</button>
          {:else if p.slot === "walk" || p.slot === "sitstand" || p.slot === "groundPick"}
            {#if inUse(p)}<span class="badge ai">In the simulator</span>
            {:else}<button class="btn small go" disabled={switching} onclick={() => use(p)}>{switching ? "Loading…" : "Use in the simulator"}</button>{/if}
          {/if}
        </div>
      {:else if ask}
        <div class="ask stack">
          {#if ask.files}
            <p><strong>{ask.repo} holds {ask.files.length} networks.</strong> Which one?</p>
            {#if ask.own}<p class="small quiet">These are the duck's own networks. The app already has them, under “The duck's own” below.</p>{/if}
            <ul class="files">
              {#each ask.files as file (file.path)}
                <li>
                  <div class="grow">
                    <strong>{file.name ?? file.path}</strong>
                    <p class="small quiet">{file.name ? `${file.path}. ` : ""}{file.what ?? "Its page does not say what it is"}{file.bytes ? `, ${size(file.bytes)}` : ""}.{file.description ? ` ${file.description}` : ""}</p>
                  </div>
                  <button class="btn small" onclick={() => get({ repo: ask?.repo ?? repo, path: file.path }, current?.typed ?? false)}>This one</button>
                </li>
              {/each}
            </ul>
          {:else}
            {#if ask.name || ask.description}<p><strong>{ask.name ?? ask.repo}</strong>{ask.description ? `: ${ask.description}` : ""}</p>{/if}
            {#if ask.what}
              <p>{ask.name || ask.description ? "Its page does not say what this network is for" : `The page of ${ask.repo} does not say what ${ask.path} is for`}, and the app will not guess. What is it?</p>
              <div class="seg" role="group" aria-label="What it is">
                {#each ask.what.options as option (option)}
                  <button aria-pressed={kind === option} onclick={() => (kind = option)}>{KIND[option].label}</button>
                {/each}
              </div>
              <p class="small quiet">{KIND[kind].about}</p>
            {/if}
            {#if kind === "skill" && ask.seconds !== undefined}
              <label class="row short">{ask.what ? "It runs for" : "Its page does not say how long it runs. It runs for"}<span class="unit"><input class="field" bind:value={seconds} inputmode="decimal" />seconds</span></label>
            {:else if kind === "walk" && ask.what}
              <div class="line">
                <span class="small">For a duck on</span>
                <div class="seg" role="group" aria-label="Feet or wheels">
                  <button aria-pressed={!wheels} onclick={() => (wheels = false)}><Icon name="foot" size={15} />Feet</button>
                  <button aria-pressed={wheels} onclick={() => (wheels = true)}><Icon name="wheel" size={15} />Wheels</button>
                </div>
              </div>
            {:else if kind === "pose" && ask.hold}
              {#if !ask.what}<p>This one holds a pose until it is told to stop, so it needs to know for how long, and what to hold.</p>{/if}
              <label class="row short">Hold it for<span class="unit"><input class="field" bind:value={hold} inputmode="decimal" />seconds</span></label>
              <div class="feed">
                {#if ask.hold.axes}
                  <p class="small">While it holds, the network is fed three numbers that say what to hold. Its author describes each:</p>
                  {#each feed as _, i (i)}
                    <label class="axis"><input class="field" bind:value={feed[i]} inputmode="decimal" aria-label={`Number ${i + 1}`} /><span class="small quiet">{ask.hold.axes[i] || "No note."}</span></label>
                  {/each}
                {:else}
                  <p class="small">While it holds, the network is fed three numbers that say what to hold. {ask.hold.notes ? `Its author's note on them: “${ask.hold.notes}”` : "Its author left no note on them, so its page is the place to look. Zeros are the usual start."}</p>
                  <div class="three">
                    {#each feed as _, i (i)}<input class="field" bind:value={feed[i]} inputmode="decimal" aria-label={`Number ${i + 1}`} />{/each}
                  </div>
                {/if}
              </div>
            {/if}
            {#if kind !== "walk"}
              <label class="row short">Call it<input class="field" bind:value={callIt} placeholder={ask.name ?? "its own name"} autocapitalize="off" spellcheck="false" /></label>
              <p class="small quiet">Its button on Play says this. Leave it empty to keep its own name.</p>
            {/if}
            <div class="line">
              <button class="btn firm" onclick={answer}>Add it to my shelf</button>
              <button class="btn bare" onclick={cancel}>Not now</button>
            </div>
          {/if}
        </div>
      {/if}
      {#if problem && !getting}<p class="notice bad">{problem}</p>{/if}
    </div>
  {/if}
{/snippet}

<section class="panel stack hub">
  <h2>Get one from Hugging Face</h2>
  <p class="small quiet">People share networks for the Microduck on Hugging Face: hops, rolls, dances, new ways of walking. Type a word to look for, or paste a repo's name or link. The app reads what the repo says about itself, tries the network on a simulated duck, and puts it on your shelf.</p>
  <form class="find" onsubmit={(e) => { e.preventDefault(); go(); }}>
    <input class="field" bind:value={words} placeholder="hop, dance, or owner/name" aria-label="A word to look for, or a repo's name or link" autocapitalize="off" autocomplete="off" spellcheck="false" />
    <button class="btn firm" type="submit" disabled={finding || getting}>{isRepo ? "Get it" : finding ? "Looking…" : "Find"}</button>
  </form>
  {#if !found && !finding}
    <div class="line"><button class="btn small bare lead" onclick={() => find("")}>Show the most liked ones</button></div>
  {/if}
  {#if lookProblem}<p class="notice bad">{lookProblem}</p>{/if}
  {#if current?.typed}{@render status(current.repo)}{/if}

  {#if found}
    {#if found.hits.length === 0}
      <p class="notice plain">Nothing on Hugging Face matches “{found.query}”. Try one plain word, like hop, roll, dance or walk.</p>
    {:else}
      <ul class="hits">
        {#each found.hits as hit (hit.repo)}
          <li class="hit">
            <div class="spread">
              <strong class="name">{hit.name ?? hit.repo.split("/")[1]}</strong>
              <span class="small quiet num likes">{hit.likes} {hit.likes === 1 ? "like" : "likes"}</span>
            </div>
            <p class="what">{hit.what ?? "Its page does not say what it is"}</p>
            {#if hit.description}<p class="small quiet">{hit.description}</p>{/if}
            <p class="small quiet">{hit.repo}. {hit.license ? `Licence: ${hit.license}.` : "No licence stated."}</p>
            <div class="line">
              <button class="btn small" disabled={getting} onclick={() => get({ repo: hit.repo }, false)}><Icon name="download" size={15} />Get it</button>
              <a class="btn small bare" href={page(hit.repo)} target="_blank" rel="noopener noreferrer">See its page</a>
            </div>
            {#if !current?.typed}{@render status(hit.repo)}{/if}
          </li>
        {/each}
      </ul>
      <p class="small quiet">Anyone can publish there. Each of these was trained in a simulator, and most were never run on a real duck, so try one in the simulator before sending it to yours, and check its licence before you share it on.</p>
    {/if}
  {/if}
</section>

<style>
  h2 { font-size: 20px; margin: 0; }
  p { margin: 0; }
  .find { display: flex; gap: 8px; }
  .find .field { min-width: 0; }
  .lead { padding-left: 2px; }
  .hits, .files { list-style: none; margin: 0; padding: 0; display: grid; gap: 14px; }
  .hit { display: grid; gap: 6px; padding-bottom: 14px; border-bottom: 1px solid var(--ice-2); }
  .hit:last-child { border-bottom: 0; padding-bottom: 0; }
  .name { font-family: var(--display); font-size: 18px; overflow-wrap: anywhere; }
  .likes { flex: none; white-space: nowrap; }
  .what { color: var(--ink-2); }
  .status { display: grid; gap: 8px; }
  .status .notice { display: grid; gap: 6px; }
  .ask { padding: 14px; border-radius: 14px; background: var(--ice); }
  .ask .seg { justify-self: start; flex-wrap: wrap; }
  .files { gap: 10px; }
  .files li { display: flex; align-items: center; gap: 10px; }
  .files strong { overflow-wrap: anywhere; }
  .row.short { max-width: 340px; }
  .unit { display: flex; align-items: center; gap: 8px; color: var(--ink-2); }
  .unit .field { width: 96px; }
  .feed { display: grid; gap: 8px; }
  .axis { display: grid; grid-template-columns: 84px 1fr; align-items: center; gap: 10px; }
  .axis .field { min-width: 0; }
  .three { display: grid; grid-template-columns: repeat(3, 84px); gap: 8px; }
  .three .field { min-width: 0; }
  a.btn { text-decoration: none; }
  @media (max-width: 460px) { .axis { grid-template-columns: 72px 1fr; } }
</style>
