<script lang="ts">
  // "Flash now": put this app on the duck, beside its own software.
  import Qr from "../../components/Qr.svelte";
  import Steps from "../../components/Steps.svelte";
  import { link, type FlashRequest } from "../../lib/link.svelte.ts";

  const flash = $derived(link.flash);
  const companion = $derived(link.settings?.companion ?? null);

  let host = $state("");
  let details = $state(false);
  let user = $state("microduck");
  let password = $state("");
  let port = $state("");
  let keep = $state(false);
  let pauseUpdates = $state(false);
  let acceptNewKey = $state(false);
  let plan = $state<string[]>([]);
  let problem = $state("");
  let sending = $state(false);
  let sent = $state("");

  $effect(() => {
    if (!host) host = flash?.host || companion?.host || link.duck?.remembered?.host || "";
  });

  const request = (): FlashRequest => ({
    host: host.trim(),
    port: Number(port) > 0 ? Number(port) : undefined,
    user: user.trim() && user.trim() !== "microduck" ? user.trim() : undefined,
    password: password || undefined,
    keep,
    pauseUpdates,
    acceptNewKey,
  });

  async function run(job: "check" | "install" | "remove" | "build"): Promise<void> {
    problem = "";
    sent = "";
    try {
      if (job === "build") await link.flashBuild();
      else if (job === "check") plan = await link.flashCheck(request());
      else if (job === "install") await link.flashInstall(request());
      else await link.flashRemove(request());
    } catch (error) {
      problem = (error as Error).message;
    }
  }

  async function send(): Promise<void> {
    sending = true;
    sent = "";
    problem = "";
    try {
      const done = await link.sendMoves();
      sent = done.added === done.sent ? `${done.sent} of your moves are on the duck now.` : `${done.added} of ${done.sent} moves arrived. ${done.skipped[0] ?? ""}`;
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      sending = false;
    }
  }

  const working = $derived(flash?.running === true);
  const checked = $derived(flash?.job === "check" && !flash.running && flash.result?.ok === true && flash.host === host.trim());
  const keyChanged = $derived(flash?.result?.ok === false && /identity key/.test(flash.result.text));
  const mb = (bytes: number): string => `${(bytes / 1e6).toFixed(0)} MB`;
  const JOB = { check: "Checking the duck", install: "Installing on the duck", remove: "Taking the app off the duck" } as const;
</script>

<div class="stack">
  <p>This copies the app onto the duck, beside the software it came with. The duck then serves this same remote itself: your phone talks straight to the duck, the sticks steer it, your moves play on it, and the 3D view shows its real joints. Nothing the duck shipped with is replaced, and one button takes the app off again.</p>
  <p class="notice">This has not been tried on a real duck yet. It is tested from end to end against a pretend one. “Check the duck” only looks and changes nothing, so start there.</p>

  {#if companion}
    <div class="has stack">
      <div class="spread">
        <div>
          <strong>The app is on {companion.host}</strong>
          <p class="small quiet">Version {companion.version}. Open it on any device on the same Wi-Fi.</p>
        </div>
        <a class="btn small firm" href={companion.url} target="_blank" rel="noreferrer">Open it</a>
      </div>
      {#if link.boot?.phone}
        <div class="line phone">
          <Qr text={`${companion.url}/?code=${link.boot.phone.code}`} size={132} label="QR code that opens the app on the duck" />
          <p class="small words">Point a phone's camera here to open the duck's own remote. It asks for nothing else: the code is in the link.</p>
        </div>
      {/if}
      <div class="line">
        <button class="btn" disabled={sending} onclick={send}>{sending ? "Sending…" : "Send my moves to the duck"}</button>
        {#if sent}<span class="small">{sent}</span>{/if}
      </div>
    </div>
  {/if}

  <ol class="how">
    <li><strong>Open the duck's door.</strong> With the duck on and on your Wi-Fi, hold the RESET pinhole on its face for five seconds with a pin. It honks and its light blinks blue: it accepts a login over Wi-Fi for the next 30 minutes.</li>
    <li>
      <strong>Say where it is.</strong>
      <div class="stack inset">
        <input class="field" bind:value={host} placeholder="duck-1a2b.local or 192.168.1.20" aria-label="The duck's address" autocapitalize="off" autocomplete="off" spellcheck="false" disabled={working} />
        <button type="button" class="btn small bare left" aria-expanded={details} onclick={() => (details = !details)}>{details ? "Hide login details" : "Login details"}</button>
        {#if details}
          <div class="grid3">
            <label class="row">Name<input class="field" bind:value={user} autocapitalize="off" autocomplete="off" spellcheck="false" /></label>
            <label class="row">Password<input class="field" type="password" bind:value={password} placeholder="microduck" autocomplete="off" /></label>
            <label class="row">Port<input class="field" bind:value={port} placeholder="22" inputmode="numeric" /></label>
          </div>
          <p class="small quiet">Every Microduck ships with the same login, microduck and microduck, and the app uses it unless you type another. The password is used for this one job and not saved.</p>
        {/if}
      </div>
    </li>
    <li>
      <strong>Have the duck's copy ready.</strong>
      <div class="stack inset">
        {#if flash?.bundle.ready}
          <div class="spread">
            <span class="small">Built: version {flash.bundle.version}, {mb(flash.bundle.bytes)}.</span>
            <button class="btn small" disabled={flash.build.running || working} onclick={() => run("build")}>{flash.build.running ? "Building…" : "Build it again"}</button>
          </div>
        {:else}
          <div class="spread">
            <span class="small">Not built yet. Building takes a minute and needs Bun on this computer.</span>
            <button class="btn small firm" disabled={flash?.build.running} onclick={() => run("build")}>{flash?.build.running ? "Building…" : "Build it"}</button>
          </div>
        {/if}
        {#if flash?.build.running || flash?.build.problem}
          <pre class="log" class:bad={!flash.build.running && flash.build.problem}>{flash.build.log.join("\n")}</pre>
        {/if}
      </div>
    </li>
    <li>
      <strong>Choose how it stays.</strong>
      <div class="stack inset">
        <label class="tick"><input type="checkbox" bind:checked={keep} disabled={working} /><span><strong>Start with the duck</strong><span class="small quiet">Without this, restarting the duck stops the app and Install brings it back. With it, the installer opens the duck's protected system partition for a moment to add one start-up entry. A power cut in that moment could harm the system: do it on a charged battery.</span></span></label>
        <label class="tick"><input type="checkbox" bind:checked={pauseUpdates} disabled={working} /><span><strong>Pause the duck's automatic system updates</strong><span class="small quiet">A system update removes the start-up entry (your moves stay). Pausing avoids that; you then update when you choose.</span></span></label>
      </div>
    </li>
  </ol>

  <div class="line">
    <button class="btn firm" disabled={working || !host.trim()} onclick={() => run("check")}>Check the duck</button>
    <button class="btn go" disabled={working || !checked || !flash?.bundle.ready} onclick={() => run("install")}>Install on the duck</button>
    <button class="btn small bare" disabled={working || !host.trim()} onclick={() => run("remove")}>Take it off the duck</button>
  </div>
  {#if !checked && !working && host.trim()}<p class="small quiet">Install unlocks after a check of this address passes.</p>{/if}
  {#if problem}<p class="notice bad">{problem}</p>{/if}

  {#if flash && flash.job && flash.steps.length}
    <section class="job" aria-live="polite">
      <h4>{JOB[flash.job]}{flash.running ? "…" : ""}</h4>
      <Steps steps={flash.steps} />
      {#if flash.result}
        <p class="notice" class:good={flash.result.ok} class:bad={!flash.result.ok}>{flash.result.text}</p>
      {/if}
      {#if keyChanged}
        <label class="tick"><input type="checkbox" bind:checked={acceptNewKey} /><span><strong>It was reset or updated</strong><span class="small quiet">Tick this and run the job again.</span></span></label>
      {/if}
      {#if checked && plan.length}
        <div class="plan">
          <h4>What Install will do</h4>
          <ol>{#each plan as line (line)}<li>{line}</li>{/each}</ol>
        </div>
      {/if}
    </section>
  {/if}

  <details class="wipe">
    <summary>Replacing the duck's whole system instead</summary>
    <div class="stack">
      <p>You can wipe the duck and run only your own software, and this app does not do that for you. Here is why, and what it takes.</p>
      <p>The program that keeps the duck on its feet, <strong>robotd</strong>, is part of the system it ships with: it reads the fifteen motors and the balance sensor fifty times a second, runs the walking networks, and catches falls. Wipe the system and that is gone too, so your own software would have to do all of it before the duck can stand. The app on the duck gives you your own remote, moves and brains while that keeps working underneath.</p>
      <p>If you still want a different system: it is done with the head opened, a USB-C cable to the board inside, and Pollen's own flashing script on a computer (<span class="path">microduck_yocto/docs/flashing.md</span>, using rkdeveloptool). Before you start, download the stock release so you can put it back, and save the duck's settings folder; Install above does that second part for you. Reflashing the stock release is the way back.</p>
    </div>
  </details>
</div>

<style>
  .has { background: #e2f1e9; border-radius: var(--r-tile); padding: var(--s4); }
  .phone { align-items: center; gap: var(--s4); }
  .words { flex: 1 1 200px; min-width: 0; margin: 0; }
  .how { margin: 0; padding-left: 22px; display: grid; gap: var(--s4); }
  .how > li { padding-left: 4px; line-height: 1.45; }
  .how > li::marker { font-family: var(--display); font-weight: 700; color: var(--sea-deep); }
  .inset { margin-top: var(--s2); }
  .left { justify-self: start; padding-left: 0; }
  .grid3 { display: grid; grid-template-columns: 1fr 1fr 84px; gap: var(--s2); }
  .row { display: grid; gap: 6px; font-weight: 600; font-size: 14.5px; min-width: 0; }
  .tick { display: grid; grid-template-columns: 22px 1fr; gap: 10px; align-items: start; cursor: pointer; }
  .tick input { width: 20px; height: 20px; margin: 2px 0 0; accent-color: var(--sea); }
  .tick span { display: grid; gap: 2px; }
  .log { margin: 0; padding: 10px 12px; border-radius: 10px; background: var(--ink); color: #dbe9f0; font: 12.5px/1.45 ui-monospace, "SF Mono", Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 9.5em; overflow: auto; }
  .log.bad { background: #5c1a1d; }
  .job { display: grid; gap: var(--s3); background: var(--ice); border-radius: var(--r-tile); padding: var(--s4); }
  h4 { margin: 0; font-family: var(--display); font-size: 17px; }
  .plan { border-top: 1px solid var(--ice-3); padding-top: var(--s3); display: grid; gap: var(--s2); }
  .plan ol { margin: 0; padding-left: 20px; display: grid; gap: 6px; font-size: 14.5px; line-height: 1.4; }
  .wipe { border-top: 1px solid var(--ice-2); padding-top: var(--s3); }
  .wipe summary { cursor: pointer; font-weight: 600; color: var(--sea-deep); }
  .wipe .stack { margin-top: var(--s3); font-size: 15px; line-height: 1.5; }
  .path { font: 13.5px ui-monospace, "SF Mono", Menlo, monospace; overflow-wrap: anywhere; }
  @media (max-width: 420px) { .grid3 { grid-template-columns: 1fr 1fr; } }
</style>
