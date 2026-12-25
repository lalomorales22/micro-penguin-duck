import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// The robot's 3D model and the policies stay out of the bundle: the server
// hands out what the viewer needs from public/model/render itself.
export default defineConfig({
  plugins: [svelte()],
  publicDir: "static",
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", chunkSizeWarningLimit: 900 },
  server: { host: true },
});
