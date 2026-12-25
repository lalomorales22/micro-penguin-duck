<script lang="ts">
  // One labelled slider with its value beside it. Two-sided ones show where zero is.
  let {
    label,
    value = $bindable(0),
    min,
    max,
    step = 1,
    unit = "",
    left = "",
    right = "",
    format,
    onchange,
  }: {
    label: string;
    value?: number;
    min: number;
    max: number;
    step?: number;
    unit?: string;
    /** What the low and high ends mean, for two-sided sliders ("right" / "left"). */
    left?: string;
    right?: string;
    /** How to write the size of the value ("half", "¾"); the side is added after it. */
    format?: (size: number) => string;
    onchange?: (value: number) => void;
  } = $props();

  const sided = $derived(min < 0 && max > 0);
  const size = (v: number): string => (format ? format(Math.abs(v)) : `${Math.abs(Number(v.toFixed(2)))}${unit}`);
  const shown = $derived.by(() => {
    if (!sided || (!left && !right)) return value === 0 && format ? "—" : size(value);
    if (value === 0) return "—";
    return `${size(value)} ${value > 0 ? right : left}`;
  });
</script>

<label class="slide" class:sided>
  <span class="name">{label}</span>
  <input
    type="range"
    {min}
    {max}
    {step}
    value={value}
    oninput={(event) => {
      value = Number(event.currentTarget.value);
      onchange?.(value);
    }}
    ondblclick={() => {
      if (sided) {
        value = 0;
        onchange?.(0);
      }
    }}
  />
  <span class="val num">{shown}</span>
</label>

<style>
  .slide { display: grid; grid-template-columns: 92px 1fr 84px; align-items: center; gap: 10px; font-size: 14.5px; min-height: 36px; }
  .name { color: var(--ink-2); }
  .val { text-align: right; color: var(--ink); font-weight: 600; white-space: nowrap; }
  input { width: 100%; accent-color: var(--sea); margin: 0; }
  .sided input { background: linear-gradient(var(--ice-3), var(--ice-3)) center / 2px 14px no-repeat; }
  @media (max-width: 380px) { .slide { grid-template-columns: 78px 1fr 74px; gap: 8px; } }
</style>
