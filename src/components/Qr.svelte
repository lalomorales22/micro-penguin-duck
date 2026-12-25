<script lang="ts">
  // A QR code, drawn as one path so it stays sharp at any size.
  import qrcode from "qrcode-generator";

  let { text, size = 168, label }: { text: string; size?: number; label: string } = $props();

  const art = $derived.by(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    }
    return { n, d };
  });
</script>

<svg class="qr" width={size} height={size} viewBox="-2 -2 {art.n + 4} {art.n + 4}" role="img" aria-label={label} shape-rendering="crispEdges">
  <rect x="-2" y="-2" width={art.n + 4} height={art.n + 4} fill="#fff" />
  <path d={art.d} fill="#12233a" />
</svg>

<style>
  .qr { display: block; border-radius: 10px; flex: none; }
</style>
