<script lang="ts">
  // The learning curve of a practice session: how far off the best version is
  // after each round. One line, one axis; the numbers are also in a table below.
  interface Point { round: number; best: number; offCm: number; offDeg: number }

  let { history, rounds, target = 3 }: { history: Point[]; rounds: number; target?: number } = $props();

  let width = $state(320);
  const height = 172;
  const m = { top: 24, right: 20, bottom: 28, left: 32 };

  /** A round number just above the largest value, and the step between gridlines. */
  const scale = $derived.by(() => {
    const most = Math.max(...history.map((p) => p.best), target * 2);
    const step = [1, 2, 5, 10, 20, 50, 100, 200].find((s) => most / s <= 4) ?? 500;
    const top = Math.ceil(most / step) * step;
    return { top, ticks: Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) };
  });
  const everyRound = $derived(rounds <= 6 ? 1 : rounds <= 14 ? 2 : rounds <= 20 ? 4 : 5);
  const roundTicks = $derived(Array.from({ length: Math.floor(rounds / everyRound) + 1 }, (_, i) => i * everyRound));

  const x = (round: number): number => m.left + (round / Math.max(1, rounds)) * (width - m.left - m.right);
  const y = (value: number): number => m.top + (1 - Math.min(value, scale.top) / scale.top) * (height - m.top - m.bottom);
  const line = $derived(history.map((p) => `${x(p.round).toFixed(1)},${y(p.best).toFixed(1)}`).join(" "));
  const first = $derived(history[0]);
  const last = $derived(history[history.length - 1]);
  const show = (value: number): string => (value >= 10 ? String(Math.round(value)) : value.toFixed(1));
  const off = (p: Point): string => `${Math.round(p.offCm)} cm and ${Math.round(p.offDeg)}° off`;
  const when = (p: Point): string => (p.round === 0 ? "Before practice" : `After round ${p.round}`);

  /** The point the reader is pointing at (or has reached with the arrow keys). */
  let active = $state<number | null>(null);
  const picked = $derived(active === null ? null : (history[active] ?? null));

  function point(event: PointerEvent): void {
    const box = (event.currentTarget as SVGElement).getBoundingClientRect();
    const round = ((event.clientX - box.left - m.left) / (width - m.left - m.right)) * rounds;
    let nearest = 0;
    history.forEach((p, i) => {
      if (Math.abs(p.round - round) < Math.abs(history[nearest].round - round)) nearest = i;
    });
    active = nearest;
  }

  function key(event: KeyboardEvent): void {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const from = active ?? history.length - 1;
    active = Math.max(0, Math.min(history.length - 1, from + (event.key === "ArrowLeft" ? -1 : 1)));
  }
</script>

<figure class="curve">
  <figcaption>
    <strong>Miss score of the best version, round by round</strong>
    <span class="small quiet">Centimetres from the target, plus one for every 3° it faces the wrong way. Lower is better.</span>
    <!-- Named here and not on the chart: down there the curve runs straight through it. -->
    <span class="small quiet"><i class="dash" aria-hidden="true"></i>On target: {target} or less.</span>
  </figcaption>
  <div class="plot" bind:clientWidth={width}>
    <!-- The chart is one picture to a screen reader, and the arrow keys read it round by round. -->
    <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
    <svg
      {width} {height} role="img" tabindex="0"
      aria-label={`Learning curve: the miss score went from ${show(first.best)} to ${show(last.best)} over ${last.round} of ${rounds} rounds. Use the arrow keys to read each round.`}
      onpointermove={point} onpointerdown={point} onpointerleave={() => (active = null)}
      onfocus={() => (active ??= history.length - 1)} onblur={() => (active = null)} onkeydown={key}
    >
      {#each scale.ticks as tick (tick)}
        <line x1={m.left} x2={width - m.right} y1={y(tick)} y2={y(tick)} class={tick === 0 ? "base" : "grid"} />
        <text x={m.left - 8} y={y(tick) + 4} text-anchor="end" class="tick">{tick}</text>
      {/each}
      {#each roundTicks as tick (tick)}
        <text x={x(tick)} y={height - 8} text-anchor={tick === 0 ? "start" : "middle"} class="tick">{tick === 0 ? "start" : tick}</text>
      {/each}
      <text x={width - m.right} y={height - 8} text-anchor="end" class="tick axis">{roundTicks.includes(rounds) ? "" : `round ${rounds}`}</text>

      <line x1={m.left} x2={width - m.right} y1={y(target)} y2={y(target)} class="target" />

      {#if picked}
        <line x1={x(picked.round)} x2={x(picked.round)} y1={m.top - 6} y2={height - m.bottom} class="cross" />
      {/if}
      <polyline points={line} class="best" />
      {#if history.length > 1}
        <text x={x(first.round) + 2} y={y(first.best) - 9} class="value">{show(first.best)}</text>
      {/if}
      <circle cx={x(last.round)} cy={y(last.best)} r="5" class="dot" />
      <text x={x(last.round)} y={y(last.best) - 11} text-anchor={x(last.round) > width - 50 ? "end" : "middle"} class="value">{show(last.best)}</text>
      {#if picked && picked !== last}
        <circle cx={x(picked.round)} cy={y(picked.best)} r="5" class="dot" />
      {/if}
    </svg>
    {#if picked}
      <div class="tip" style:left={`${Math.max(74, Math.min(width - 74, x(picked.round)))}px`} style:top={`${Math.max(0, y(picked.best) - 78)}px`}>
        <span class="lead"><i></i><strong>{show(picked.best)}</strong> miss score</span>
        <span>{off(picked)}</span>
        <span class="quiet">{when(picked)}</span>
      </div>
    {/if}
  </div>
  <details>
    <summary>The numbers</summary>
    <table>
      <thead><tr><th>Round</th><th>Miss score</th><th>From the target</th><th>Facing off by</th></tr></thead>
      <tbody>
        {#each history as p (p.round)}
          <tr><td>{p.round === 0 ? "start" : p.round}</td><td>{show(p.best)}</td><td>{Math.round(p.offCm)} cm</td><td>{Math.round(p.offDeg)}°</td></tr>
        {/each}
      </tbody>
    </table>
  </details>
</figure>

<style>
  .curve { margin: 0; display: grid; gap: 8px; }
  figcaption { display: grid; gap: 2px; }
  figcaption strong { font-family: var(--display); font-weight: 650; font-size: 15px; }
  .plot { position: relative; }
  svg { display: block; touch-action: pan-y; border-radius: 8px; }
  .grid { stroke: var(--ice-2); stroke-width: 1; }
  .base { stroke: var(--ice-3); stroke-width: 1; }
  .tick { font-size: 11.5px; fill: var(--ink-2); font-variant-numeric: tabular-nums; }
  .target { stroke: var(--ink-2); stroke-width: 1.5; stroke-dasharray: 6 4; }
  .dash { display: inline-block; width: 24px; margin-right: 8px; border-top: 1.5px dashed var(--ink-2); vertical-align: middle; }
  .cross { stroke: var(--ink-2); stroke-width: 1; }
  .best { fill: none; stroke: var(--sea); stroke-width: 2; stroke-linejoin: round; stroke-linecap: round; }
  .dot { fill: var(--sea); stroke: var(--snow); stroke-width: 2; }
  .value { font-size: 13px; font-weight: 650; fill: var(--ink); }
  .tip {
    position: absolute; transform: translateX(-50%); pointer-events: none; display: grid; gap: 1px; min-width: 132px;
    padding: 8px 10px; border-radius: 10px; background: var(--ink); color: var(--snow); font-size: 13px; line-height: 1.3;
    box-shadow: 0 8px 20px -10px rgb(18 35 58 / 0.7);
  }
  .tip .lead { display: flex; align-items: baseline; gap: 6px; }
  .tip .lead strong { font-size: 16px; }
  .tip i { width: 12px; height: 2px; border-radius: 1px; background: #6ec1e0; align-self: center; }
  .tip .quiet { color: #b9c8d6; }
  details { font-size: 14px; }
  summary { cursor: pointer; color: var(--sea-deep); min-height: 32px; display: flex; align-items: center; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { text-align: right; padding: 5px 4px; border-bottom: 1px solid var(--ice-2); }
  th { font-weight: 600; color: var(--ink-2); font-size: 12.5px; }
  th:first-child, td:first-child { text-align: left; }
</style>
