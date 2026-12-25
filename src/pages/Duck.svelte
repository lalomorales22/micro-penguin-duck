<script lang="ts">
  // The Duck page: which duck the app is talking to, and how to reach yours.
  import Qr from "../components/Qr.svelte";
  import { link } from "../lib/link.svelte.ts";
  import { ui } from "../lib/ui.svelte.ts";
  import Flash from "./duck/Flash.svelte";
  import Wifi from "./duck/Wifi.svelte";

  const duck = $derived(link.duck);
  const on = $derived(duck?.onStage ?? null);
  const live = $derived(link.state);
  const onboard = $derived(link.boot?.onboard === true);
  const phone = $derived(link.boot?.phone ?? null);

  let busy = $state(false);
  let problem = $state("");
  let wearing = $state(false);

  async function practice(start: boolean): Promise<void> {
    busy = true;
    problem = "";
    try {
      await link.practiceDuck(start);
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      busy = false;
    }
  }

  async function wear(footwear: "feet" | "wheels"): Promise<void> {
    if (live?.footwear === footwear) return;
    wearing = true;
    await link.arrange({ footwear });
    await link.whenReady(12_000);
    wearing = false;
  }

  const battery = $derived(on ? (on.percent !== null ? `${Math.round(on.percent)}%` : on.volts !== null ? `${on.volts.toFixed(1)} V` : "") : "");
  const phoneLink = $derived(phone && phone.urls[0] ? `${phone.urls[0]}?code=${phone.code}` : "");
</script>

<div class="page stack">
  <h1>Duck</h1>

  <section class="panel stack who" class:real={on !== null}>
    {#if onboard}
      <h2>{on ? `${on.name} is here` : "Waiting for the duck"}</h2>
      <p>{on ? "This is the duck's own copy of the app. You are talking straight to it: no computer in between." : "This copy of the app runs on the duck, and the duck's control service is not answering yet. It keeps trying by itself."}</p>
    {:else if on?.kind === "practice"}
      <div class="spread">
        <h2>The practice duck is on stage</h2>
        <button class="btn small" disabled={busy} onclick={() => practice(false)}>Back to the simulator</button>
      </div>
      <p>It is the simulator behind the real duck's own protocol: every stick, trick and move travels the way it will to your duck, and the picture is drawn from the joint angles it reports. If it works here, the wiring is right.</p>
    {:else if on}
      <div class="spread">
        <h2>{on.name} is on stage</h2>
        <button class="btn small" disabled={busy} onclick={() => practice(false)}>Let it go</button>
      </div>
      <p>Reached through {on.via}. The 3D view is drawn from the joints it reports.</p>
    {:else}
      <h2>The simulator is on stage</h2>
      <p>Everything you build here is made of the same commands the real duck takes, and the simulated one runs the same walking networks. What plays here will play there.</p>
    {/if}
    {#if on}
      <dl class="facts">
        <div><dt>Battery</dt><dd class="num">{battery || "unknown"}</dd></div>
        <div><dt>Wearing</dt><dd>{live?.footwear === "wheels" ? "Wheels" : "Feet"}</dd></div>
        <div><dt>Right now</dt><dd>{live?.loading ? "Getting ready" : live?.fallen ? "Down" : !live?.awake ? "Asleep" : live.seat !== "up" ? "Sitting" : live.ready ? "Standing" : "Getting up"}</dd></div>
      </dl>
      {#if !on.healthy}<p class="notice bad">The duck says something is wrong{on.reason ? `: ${on.reason}` : ""}.</p>{/if}
      <div class="spread">
        <span class="small">Tell it what it is wearing</span>
        <div class="seg" role="group" aria-label="What the duck is wearing">
          <button aria-pressed={live?.footwear === "feet"} disabled={wearing} onclick={() => wear("feet")}>Feet</button>
          <button aria-pressed={live?.footwear === "wheels"} disabled={wearing} onclick={() => wear("wheels")}>Wheels</button>
        </div>
      </div>
      <p class="small quiet">The wheels are the clip-on skates. Fit them with the duck asleep, then switch here: the duck loads its skating networks and stands up again.</p>
      <button class="btn go" onclick={() => ui.go("play")}>Drive it</button>
    {/if}
    {#if duck?.busy}<p class="notice plain">{duck.busy}</p>{/if}
    {#if problem || duck?.problem}<p class="notice bad">{problem || duck?.problem}</p>{/if}
  </section>

  {#if phone && phoneLink}
    <section class="panel">
      <h3>Use it from your phone</h3>
      <div class="line phone">
        <Qr text={phoneLink} label="QR code that opens the app on a phone" />
        <div class="stack words">
          <p>Point your phone's camera at this, on the same Wi-Fi. It opens the remote with nothing to type.</p>
          <p class="small quiet">Or go to <strong class="addr">{phone.urls[0]}</strong> and type the code <strong class="code num">{phone.code}</strong>.</p>
        </div>
      </div>
    </section>
  {/if}

  {#if !onboard}
    <section class="panel stack">
      <h3>A practice duck</h3>
      <p>No duck on the desk yet? This one behaves like yours will, wire format and all. Use it to rehearse.</p>
      {#if on?.kind === "practice"}
        <p class="notice good">It is on stage now.</p>
      {:else}
        <div class="line"><button class="btn firm" disabled={busy || duck?.busy != null} onclick={() => practice(true)}>{busy ? "Waking it…" : "Put it on stage"}</button></div>
      {/if}
    </section>

    <section class="panel stack">
      <h3>Your duck, over Wi-Fi</h3>
      <Wifi />
    </section>

    <section class="panel stack">
      <h3>Flash now: put this app on your duck</h3>
      <Flash />
    </section>
  {:else}
    <section class="panel stack">
      <h3>Moves from your computer</h3>
      <p>In the app on your computer, open Duck and press “Send my moves to the duck”. They appear here under Moves.</p>
    </section>
  {/if}
</div>

<style>
  .page { padding: var(--s4); padding-bottom: var(--s6); }
  h1 { margin: 0; font-family: var(--display); font-size: 30px; letter-spacing: -0.01em; }
  h2 { margin: 0; font-family: var(--display); font-size: 21px; line-height: 1.2; }
  h3 { margin: 0 0 var(--s2); font-family: var(--display); font-size: 19px; }
  p { margin: 0; line-height: 1.45; }
  .who { background: var(--ink); color: var(--snow); }
  .who p { color: #c9d8e3; }
  .who .small.quiet { color: #9fb3c3; }
  .who.real { background: linear-gradient(160deg, #15617f, #12233a 70%); }
  .who .btn.small { background: rgb(255 255 255 / 0.14); color: var(--snow); box-shadow: none; }
  .who .seg { background: rgb(255 255 255 / 0.14); }
  .who .seg button { color: #dbe7ee; }
  .who .seg button[aria-pressed="true"] { background: var(--snow); color: var(--ink); }
  .facts { display: grid; grid-template-columns: repeat(3, 1fr); gap: var(--s2); margin: 0; }
  .facts div { background: rgb(255 255 255 / 0.1); border-radius: 12px; padding: 10px 12px; }
  dt { font-size: 13px; color: #9fb3c3; }
  dd { margin: 0; font-family: var(--display); font-weight: 650; font-size: 18px; }
  .phone { align-items: center; gap: var(--s4); }
  .words { flex: 1 1 210px; min-width: 0; }
  .addr { overflow-wrap: anywhere; color: var(--ink); }
  .code { font-family: var(--display); font-size: 18px; letter-spacing: 0.04em; white-space: nowrap; color: var(--ink); }
</style>
