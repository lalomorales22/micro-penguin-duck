<script lang="ts">
  // Who writes a move when you ask for one: a model on your own network,
  // Claude over the internet, or nobody.
  import { onMount } from "svelte";
  import Ask from "../components/Ask.svelte";
  import Icon from "../components/Icon.svelte";
  import { api } from "../lib/api.ts";
  import { link } from "../lib/link.svelte.ts";

  interface LocalModel { name: string; size: number; parameters: string }
  interface Status {
    provider: string;
    ollama: { host: string; reachable: boolean; models: LocalModel[]; error?: string };
    claude: { keySet: boolean; model: string };
  }

  const ai = $derived(link.settings?.ai);
  let status = $state<Status | null>(null);
  let host = $state(link.settings?.ai.ollamaHost ?? "");
  let finding = $state(false);
  let key = $state("");
  let testing = $state(false);
  let test = $state<{ ok: boolean; text: string } | null>(null);

  async function refresh(): Promise<void> {
    try {
      status = await api<Status>("GET", "/api/ai/status");
    } catch {
      status = null;
    }
  }

  onMount(() => void refresh());

  async function change(settings: Parameters<typeof link.saveSettings>[0]): Promise<boolean> {
    try {
      await link.saveSettings(settings);
      return true;
    } catch (problem) {
      link.note("warn", (problem as Error).message);
      return false;
    }
  }

  async function find(): Promise<void> {
    finding = true;
    try {
      const found = await api<{ host: string; models: LocalModel[] }>("POST", "/api/ai/detect");
      host = found.host;
      link.note("done", `Found Ollama at ${found.host.replace(/^https?:\/\//, "")} with ${found.models.length} model${found.models.length === 1 ? "" : "s"}.`);
    } catch (problem) {
      link.note("warn", (problem as Error).message);
    } finally {
      finding = false;
      await refresh();
    }
  }

  async function saveHost(event: Event): Promise<void> {
    event.preventDefault();
    if (await change({ ai: { ollamaHost: host } })) {
      host = link.settings?.ai.ollamaHost ?? host;
      await refresh();
    }
  }

  async function testClaude(): Promise<void> {
    testing = true;
    test = null;
    try {
      const info = await api<{ name: string }>("POST", "/api/ai/check-claude");
      test = { ok: true, text: `Claude answered — ${info.name} is ready.` };
    } catch (problem) {
      test = { ok: false, text: (problem as Error).message };
    } finally {
      testing = false;
    }
  }

  async function saveKey(event: Event): Promise<void> {
    event.preventDefault();
    if (!key.trim()) return;
    if (await change({ claudeKey: key })) {
      key = "";
      await testClaude();
    }
  }

  const gb = (bytes: number): string => (bytes ? `${(bytes / 1e9).toFixed(1)} GB` : "");
  const shortHost = $derived((status?.ollama.host ?? ai?.ollamaHost ?? "").replace(/^https?:\/\//, ""));
</script>

<div class="ai">
  <h1>Who writes the moves?</h1>
  <p class="lede">Ask for a move in plain words and a model writes it as steps. The simulator plays it first and hands the measurements back, so the model can correct itself once before you see it. Nothing reaches a duck until you press Play.</p>

  <section class="choice" class:on={ai?.provider === "ollama"}>
    <button class="pick" aria-pressed={ai?.provider === "ollama"} onclick={() => change({ ai: { provider: "ollama" } })}>
      <span class="radio"></span>
      <span><strong>A model on your network</strong><span class="small quiet">Ollama, on this computer or another one at home. Nothing leaves the house.</span></span>
    </button>
    {#if ai?.provider === "ollama"}
      <div class="inside">
        <form class="line" onsubmit={saveHost}>
          <input class="field grow" bind:value={host} placeholder="mac-mini.local:11434" aria-label="Where Ollama runs" autocapitalize="off" autocomplete="off" spellcheck="false" />
          {#if host.trim() !== (ai?.ollamaHost ?? "")}
            <button class="btn firm">Use this address</button>
          {:else}
            <button type="button" class="btn" disabled={finding} onclick={find}>{finding ? "Looking…" : "Find it for me"}</button>
          {/if}
        </form>
        {#if status === null}
          <p class="small quiet">Checking…</p>
        {:else if status.ollama.reachable}
          {#if status.ollama.models.length}
            <label class="row">Model
              <select class="field" value={ai.ollamaModel} onchange={(e) => change({ ai: { ollamaModel: e.currentTarget.value } })}>
                {#if !ai.ollamaModel}<option value="">Choose a model</option>{/if}
                {#each status.ollama.models as model (model.name)}
                  <option value={model.name}>{model.name}{model.parameters ? ` — ${model.parameters}` : ""}{model.size ? `, ${gb(model.size)}` : ""}</option>
                {/each}
              </select>
            </label>
            <p class="notice good">Connected to {shortHost}. Models around 8 to 30 billion parameters write the best moves; smaller ones are quicker but miss more often.</p>
          {:else}
            <p class="notice">Ollama answers at {shortHost}, but it has no chat model yet. On that machine run <strong>ollama pull qwen3.5</strong> (or any model you like), then press Find it for me.</p>
          {/if}
        {:else}
          <p class="notice">{status.ollama.error ?? "Ollama is not answering."} Asking for moves will not work until it does — your saved moves and the remote are not affected.</p>
        {/if}
      </div>
    {/if}
  </section>

  <section class="choice" class:on={ai?.provider === "claude"}>
    <button class="pick" aria-pressed={ai?.provider === "claude"} onclick={() => change({ ai: { provider: "claude" } })}>
      <span class="radio"></span>
      <span><strong>Claude</strong><span class="small quiet">Anthropic's models over the internet. The most reliable choreographer; each request costs a little.</span></span>
    </button>
    {#if ai?.provider === "claude"}
      <div class="inside">
        <label class="row">Model
          <select class="field" value={ai.claudeModel} onchange={(e) => { test = null; void change({ ai: { claudeModel: e.currentTarget.value } }); }}>
            {#each link.boot?.claudeModels ?? [] as model (model.id)}<option value={model.id}>{model.label} — {model.about}</option>{/each}
          </select>
        </label>

        {#if ai.claudeKeySet}
          <div class="spread">
            <span class="small">An API key is saved on this computer.</span>
            {#if link.boot?.local}<button class="btn small bare" onclick={() => { test = null; void change({ claudeKey: null }); }}>Remove it</button>{/if}
          </div>
        {:else if link.boot?.local}
          <p class="small">Sign in once in a terminal on this computer with <strong>ant auth login</strong> and there is no key to copy — then press Test. Or paste an API key here; it stays in this computer's data folder and is never sent to a browser.</p>
          <form class="line" onsubmit={saveKey}>
            <input class="field grow" type="password" bind:value={key} placeholder="sk-ant-…" aria-label="Claude API key" autocomplete="off" spellcheck="false" />
            <button class="btn firm" disabled={!key.trim()}>Save key</button>
          </form>
        {:else}
          <p class="notice plain">For safety, Claude's key can only be set on the computer that runs the app, not from this device.</p>
        {/if}

        <div class="line">
          <button class="btn" disabled={testing} onclick={testClaude}>{testing ? "Asking Claude…" : "Test"}</button>
          {#if test}<p class="notice grow" class:good={test.ok} class:bad={!test.ok}>{test.text}</p>{/if}
        </div>
        <p class="small quiet">Your request, the move being changed and the simulator's numbers are sent to Anthropic. If Claude declines a request, another Claude model may answer it instead.</p>
      </div>
    {/if}
  </section>

  <section class="choice" class:on={ai?.provider === "off"}>
    <button class="pick" aria-pressed={ai?.provider === "off"} onclick={() => change({ ai: { provider: "off" } })}>
      <span class="radio"></span>
      <span><strong>Nobody</strong><span class="small quiet">No AI and no network. The remote, recording and your saved moves work as always; the ask box searches your moves.</span></span>
    </button>
  </section>

  <section class="try">
    <h2>Try it</h2>
    <Ask
      examples={link.footwear === "wheels"
        ? ["Glide forward and spin around", "Roll in a slow circle", "Crouch, then kick"]
        : ["Walk a triangle and end where you started", "Do a happy little dance", "Look around, then take a bow", "Sneak forward and kick"]}
    />
    <p class="small quiet">The duck on stage is wearing {link.footwear === "wheels" ? "wheels" : "feet"}, so that is what the move is written for.</p>
  </section>
</div>

<style>
  .ai { display: grid; gap: 14px; padding: 20px 16px 32px; align-content: start; max-width: 620px; margin: 0 auto; }
  h1 { font-size: 30px; }
  .lede { color: var(--ink-2); }
  .choice { background: var(--snow); border-radius: var(--r-panel); overflow: hidden; }
  .choice.on { box-shadow: 0 0 0 2px var(--ink); }
  .pick { width: 100%; display: grid; grid-template-columns: 24px 1fr; gap: 12px; align-items: start; padding: 16px; text-align: left; }
  .pick strong { display: block; font-family: var(--display); font-weight: 680; font-size: 18px; }
  .radio { width: 22px; height: 22px; border-radius: 50%; box-shadow: inset 0 0 0 2px var(--ice-3); margin-top: 2px; }
  .pick[aria-pressed="true"] .radio { box-shadow: inset 0 0 0 7px var(--ink); }
  .inside { display: grid; gap: 12px; padding: 0 16px 16px 52px; }
  .try { display: grid; gap: 10px; padding-top: 8px; }
  @media (max-width: 460px) { .inside { padding-left: 16px; } }
</style>
