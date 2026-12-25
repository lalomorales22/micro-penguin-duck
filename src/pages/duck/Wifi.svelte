<script lang="ts">
  // A stock duck over Wi-Fi: its status and its buttons.
  import { link } from "../../lib/link.svelte.ts";

  const duck = $derived(link.duck?.wifi ?? null);
  const remembered = $derived(link.duck?.remembered ?? null);

  let host = $state("");
  let code = $state("");
  let busy = $state(false);
  let problem = $state("");
  let pressed = $state("");

  $effect(() => {
    if (!host && remembered) host = remembered.host;
  });

  async function connect(event?: Event): Promise<void> {
    event?.preventDefault();
    busy = true;
    problem = "";
    try {
      await link.wifiConnect(host, code || undefined);
      code = "";
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      busy = false;
    }
  }

  async function press(name: string, action: Parameters<typeof link.wifiAct>[0]): Promise<void> {
    pressed = name;
    try {
      await link.wifiAct(action);
    } catch (error) {
      link.note("warn", (error as Error).message);
    } finally {
      pressed = "";
    }
  }

  const tricks = $derived((link.boot?.skills ?? []).filter((s) => s.modes.includes(duck?.mode ?? "walk") && s.name !== "sit" && s.name !== "stand"));
  const usesSavedCode = $derived(remembered?.hasCode === true && host.trim() === remembered.host && !code);
</script>

{#if duck}
  <div class="stack">
    <div class="spread">
      <div>
        <strong class="name">{duck.name ?? duck.host}</strong>
        <p class="small quiet">Connected over Wi-Fi at {duck.host}{duck.daemon ? `, software ${duck.daemon}` : ""}</p>
      </div>
      <button class="btn small" onclick={() => link.wifiDisconnect()}>Disconnect</button>
    </div>

    <dl class="facts">
      <div><dt>Battery</dt><dd class="num">{duck.percent !== null ? `${Math.round(duck.percent)}%` : duck.volts !== null ? `${duck.volts.toFixed(1)} V` : "unknown"}</dd></div>
      <div><dt>Wearing</dt><dd>{duck.mode === "roller" ? "Wheels" : duck.mode === "walk" ? "Feet" : "unknown"}</dd></div>
      <div><dt>Right now</dt><dd>{duck.awake === null ? "unknown" : !duck.awake ? "Asleep" : duck.sitting ? "Sitting" : duck.standing ? "Standing" : "Getting up"}</dd></div>
    </dl>
    {#if !duck.healthy}<p class="notice bad">The duck says something is wrong{duck.reason ? `: ${duck.reason}` : ""}.</p>{/if}

    <div class="line">
      <button class="btn go" disabled={pressed !== ""} onclick={() => press("start", { do: "start" })}>Wake up</button>
      <button class="btn" disabled={pressed !== ""} onclick={() => press("rest", { do: "rest" })}>Rest</button>
      {#if duck.mode !== "roller"}
        <button class="btn" disabled={pressed !== "" || !duck.awake} onclick={() => press("sit", { do: "skill", name: "sit" })}>{duck.sitting ? "Stand up" : "Sit"}</button>
      {/if}
      <button class="btn" disabled={pressed !== "" || !duck.awake} onclick={() => press("hold", { do: "hold" })}>Hold still</button>
    </div>

    <div class="line">
      {#each tricks as trick (trick.name)}
        <button class="btn small" disabled={pressed !== "" || !duck.awake} title={trick.about} onclick={() => press(trick.name, { do: "skill", name: trick.name })}>{trick.label}</button>
      {/each}
      {#each link.boot?.sounds ?? [] as tag (tag)}
        <button class="btn small" disabled={pressed !== ""} onclick={() => press(tag, { do: "sound", tag })}>{tag[0].toUpperCase() + tag.slice(1)}</button>
      {/each}
    </div>

    <div class="spread">
      <span class="small">Tell it what it is wearing</span>
      <div class="seg" role="group" aria-label="What the duck is wearing">
        <button aria-pressed={duck.mode === "walk"} disabled={pressed !== ""} onclick={() => press("mode", { do: "mode", mode: "walk" })}>Feet</button>
        <button aria-pressed={duck.mode === "roller"} disabled={pressed !== ""} onclick={() => press("mode", { do: "mode", mode: "roller" })}>Wheels</button>
      </div>
    </div>

    <p class="notice plain">A duck as it comes takes buttons over Wi-Fi, not the sticks: its own software refuses steering and the live 3D view on this door. To drive it and play your moves, put the app on the duck (below).</p>
  </div>
{:else}
  <form class="stack" onsubmit={connect}>
    <label class="row">Address
      <input class="field" bind:value={host} placeholder="duck-1a2b.local or 192.168.1.20" autocapitalize="off" autocomplete="off" spellcheck="false" />
    </label>
    <label class="row">Setup code
      <input class="field" type="password" bind:value={code} placeholder={usesSavedCode ? "Saved on this computer" : "md1:duck-1a2b:…"} autocapitalize="off" autocomplete="off" spellcheck="false" />
    </label>
    <p class="small quiet">The setup code is the long one on the card that came with the duck, starting with md1. It is kept on the computer running the app and never shown again.</p>
    <div class="line">
      <button class="btn firm" disabled={busy || !host.trim() || (!code.trim() && !usesSavedCode)}>{busy ? "Connecting…" : "Connect"}</button>
      {#if remembered}<button type="button" class="btn small bare" onclick={() => { host = ""; void link.wifiDisconnect(true); }}>Forget {remembered.name}</button>{/if}
    </div>
    {#if problem}<p class="notice bad">{problem}</p>{/if}
  </form>
{/if}

<style>
  .name { font-family: var(--display); font-size: 20px; }
  .facts { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--s2); margin: 0; }
  .facts div { background: var(--ice); border-radius: 12px; padding: 10px 12px; }
  dt { font-size: 13px; color: var(--ink-3); }
  dd { margin: 0; font-family: var(--display); font-weight: 650; font-size: 18px; }
  .row { display: grid; gap: 6px; font-weight: 600; font-size: 14.5px; }
  .seg button[aria-pressed="true"] { background: var(--snow); box-shadow: 0 1px 3px rgb(18 35 58 / 0.18); }
</style>
