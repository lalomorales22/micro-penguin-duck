<script lang="ts">
  // A thumb stick. Springs back to the middle unless `holds` is set, in which
  // case it stays where it was left (double-tap to centre).
  let {
    label,
    holds = false,
    disabled = false,
    value = $bindable({ x: 0, y: 0 }),
    onchange,
    hintX = "",
    hintY = "",
  }: {
    label: string;
    holds?: boolean;
    disabled?: boolean;
    value?: { x: number; y: number };
    onchange?: (x: number, y: number) => void;
    hintX?: string;
    hintY?: string;
  } = $props();

  let pad: HTMLDivElement;
  let active = $state(false);
  let pointer = -1;
  let lastTap = 0;

  /** The outer fifth of the travel is all "full", so full sticks are easy to hold, even diagonally. */
  const shape = (v: number): number => {
    const dead = 0.12;
    const a = Math.abs(v);
    if (a < dead) return 0;
    return Math.sign(v) * Math.min(1, ((a - dead) / (1 - dead)) * 1.3);
  };

  function set(x: number, y: number): void {
    value = { x, y };
    onchange?.(x, y);
  }

  function track(event: PointerEvent): void {
    const box = pad.getBoundingClientRect();
    const reach = box.width / 2 - 26;
    let dx = (event.clientX - (box.left + box.width / 2)) / reach;
    let dy = -(event.clientY - (box.top + box.height / 2)) / reach;
    const length = Math.hypot(dx, dy);
    if (length > 1) {
      dx /= length;
      dy /= length;
    }
    set(shape(dx), shape(dy));
  }

  function down(event: PointerEvent): void {
    if (disabled) return;
    const now = performance.now();
    if (holds && now - lastTap < 320) {
      set(0, 0);
      lastTap = 0;
      return;
    }
    lastTap = now;
    pointer = event.pointerId;
    pad.setPointerCapture(pointer);
    active = true;
    track(event);
  }

  function move(event: PointerEvent): void {
    if (active && event.pointerId === pointer) track(event);
  }

  function up(event: PointerEvent): void {
    if (event.pointerId !== pointer) return;
    active = false;
    pointer = -1;
    if (!holds) set(0, 0);
  }

  const knob = $derived({ x: value.x / 1.3, y: value.y / 1.3 });
</script>

<div
  class="pad"
  class:active
  class:disabled
  bind:this={pad}
  role="slider"
  aria-label={label}
  aria-valuetext={`${Math.round(value.x * 100)}, ${Math.round(value.y * 100)}`}
  aria-valuenow={Math.round(value.y * 100)}
  aria-disabled={disabled}
  tabindex="-1"
  onpointerdown={down}
  onpointermove={move}
  onpointerup={up}
  onpointercancel={up}
>
  <span class="hint top">{hintY}</span>
  <span class="hint side">{hintX}</span>
  <div class="knob" style:transform={`translate(${knob.x * 34}%, ${-knob.y * 34}%)`}></div>
</div>

<style>
  .pad {
    position: relative; width: 100%; aspect-ratio: 1; border-radius: 50%;
    background: radial-gradient(circle at 50% 42%, #f6fbfd 0 52%, var(--ice-2) 53% 100%);
    box-shadow: inset 0 0 0 1.5px var(--ice-3), inset 0 -10px 18px -12px rgb(18 35 58 / 0.3);
    touch-action: none; user-select: none; -webkit-user-select: none;
    display: grid; place-items: center;
  }
  .pad.disabled { opacity: 0.4; }
  .knob {
    width: 44%; aspect-ratio: 1; border-radius: 50%;
    background: var(--ink);
    box-shadow: 0 6px 12px -4px rgb(18 35 58 / 0.55), inset 0 2px 0 rgb(255 255 255 / 0.18);
    transition: transform 0.14s cubic-bezier(0.2, 0.9, 0.3, 1.3);
    will-change: transform;
  }
  .pad.active .knob { transition: none; background: var(--sea-deep); }
  .hint { position: absolute; font-size: 11.5px; font-weight: 600; color: var(--ink-3); pointer-events: none; }
  .hint.top { top: 7%; left: 50%; transform: translateX(-50%); }
  .hint.side { right: 6%; top: 50%; transform: translateY(-50%); }
</style>
