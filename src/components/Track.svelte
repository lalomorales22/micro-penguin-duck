<script lang="ts">
  // The app's signature: every move shown as the tracks it leaves on the ice.
  import type { MoveReport } from "../../shared/moves/rollout.ts";
  import { trackArt } from "../lib/track.ts";

  let {
    report,
    footwear = "feet",
    detail = false,
    goal = undefined,
    also = undefined,
  }: {
    report: MoveReport | undefined;
    footwear?: string;
    detail?: boolean;
    /** Where the move should end, drawn as a target. */
    goal?: { forward: number; left: number };
    /** Another run to share the drawing's scale with. */
    also?: MoveReport;
  } = $props();

  const art = $derived(report ? trackArt(report, { goal, also }) : null);
  const bar = $derived.by(() => {
    if (!art) return null;
    // A scale bar of a round length that fits in about a quarter of the tile.
    const candidates = [0.05, 0.1, 0.2, 0.5, 1, 2];
    const metres = candidates.find((c) => c / art.scale >= 18) ?? 2;
    return { width: metres / art.scale, label: metres >= 1 ? `${metres} m` : `${metres * 100} cm` };
  });
</script>

<svg class="track" class:detail viewBox="0 0 100 100" role="img" aria-label={report ? "The path this move takes, from above" : "Not tried in the simulator yet"}>
  <defs>
    <pattern id="ice-grid" width="12.500" height="12.500" patternUnits="userSpaceOnUse">
      <path d="M12.500 0H0V12.500" fill="none" stroke="#c9dde7" stroke-width=".500" />
    </pattern>
  </defs>
  <rect width="100" height="100" fill="#e3eff4" />
  <rect width="100" height="100" fill="url(#ice-grid)" />
  {#if art}
    {#if art.goal}
      <g transform={`translate(${art.goal.x.toFixed(1)} ${art.goal.y.toFixed(1)})`} fill="none" stroke="#2f9e6e" stroke-width="1.400" stroke-linecap="round">
        <circle r="6.400" />
        <path d="M0 -9.600V-7.600M0 7.600V9.600M-9.600 0H-7.600M7.600 0H9.600" />
      </g>
    {/if}
    {#if art.onTheSpot}
      <circle cx="50" cy="50" r="15" fill="none" stroke="#9dbfd0" stroke-width="1.200" stroke-dasharray="2.500 2.500" />
      {#if Math.abs(art.turned) > 20}
        {@const sweep = Math.min(Math.abs(art.turned), 330)}
        {@const dir = art.turned > 0 ? -1 : 1}
        {@const a = ((-90 + dir * sweep) * Math.PI) / 180}
        <path d={`M50 28 A22 22 0 ${sweep > 180 ? 1 : 0} ${dir > 0 ? 1 : 0} ${(50 + 22 * Math.cos(a)).toFixed(1)} ${(50 + 22 * Math.sin(a)).toFixed(1)}`} fill="none" stroke="#1d7fa6" stroke-width="2.400" stroke-linecap="round" />
      {/if}
      <ellipse cx="45.500" cy="50" rx="3" ry="4.600" fill="#1d7fa6" />
      <ellipse cx="54.500" cy="50" rx="3" ry="4.600" fill="#1d7fa6" />
    {:else}
      <polyline points={art.line} fill="none" stroke="#b6d3e0" stroke-width="5.500" stroke-linecap="round" stroke-linejoin="round" opacity=".550" />
      {#each art.prints as p, i (i)}
        {#if footwear === "wheels" || report?.footwear === "wheels"}
          <rect x={p.x - 1.300} y={p.y - 0.500} width="2.600" height="1" rx=".500" fill="#1d7fa6" transform={`rotate(${p.angle - 90} ${p.x} ${p.y})`} opacity={0.35 + 0.65 * (i / art.prints.length)} />
        {:else}
          <ellipse cx={p.x} cy={p.y} rx="1.150" ry="1.900" fill="#1d7fa6" transform={`rotate(${p.angle} ${p.x} ${p.y})`} opacity={0.35 + 0.65 * (i / art.prints.length)} />
        {/if}
      {/each}
      <circle cx={art.start.x} cy={art.start.y} r="3.400" fill="none" stroke="#12233a" stroke-width="1.300" />
      <g transform={`translate(${art.end.x} ${art.end.y}) rotate(${art.end.angle})`}>
        <path d="M0 -6.500 L4.200 2.400 L0 0.700 L-4.200 2.400 Z" fill="#ffb321" stroke="#12233a" stroke-width=".900" stroke-linejoin="round" />
      </g>
    {/if}
    {#if detail && bar}
      <path d={`M7 93.500h${bar.width.toFixed(1)}`} stroke="#12233a" stroke-width="1" stroke-linecap="round" />
      <text x="7" y="90.500" font-size="4.200" fill="#3c4f66" font-family="inherit">{bar.label}</text>
    {/if}
    {#if report?.fell}
      <circle cx="88" cy="12" r="6.500" fill="#e5484d" />
      <path d="M88 8.500v4.200M88 15.300v.200" stroke="#fff" stroke-width="1.600" stroke-linecap="round" />
    {/if}
  {:else}
    <circle cx="50" cy="50" r="3.400" fill="none" stroke="#9dbfd0" stroke-width="1.300" />
  {/if}
</svg>

<style>
  .track { display: block; width: 100%; aspect-ratio: 1; border-radius: 10px; }
  .track.detail { border-radius: 16px; }
</style>
