import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync } from "fflate";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
export default defineConfig({
  root: "web",
  plugins: [vue(), {
    name: "chrome-extension-download",
    // Generate before Vite indexes public files so the first dev download also works.
    configResolved(config) {
      const archive = zipSync(Object.fromEntries(
        ["manifest.json", "worker.js", "content.js", "popup.html", "popup.js"].map((file) =>
          [file, readFileSync(new URL("../local/extension/vega-chrome/" + file, import.meta.url))]),
      ));
      const directory = join(config.publicDir, "clients");
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "vega-chrome.zip"), archive);
    },
  }],
  server: { host: "127.0.0.1", proxy: { "/api": "http://127.0.0.1:8080", "/preview": "http://127.0.0.1:8080" } },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const file = id.replace(/\\/g, "/").split("?", 1)[0];
          if (file.includes("/node_modules/vue/") || file.includes("/node_modules/@vue/")) {
            return "vendor-vue";
          }
          if (file.includes("/node_modules/fflate/")) {
            return "vendor-fflate";
          }
          if (/\/web\/src\/pixel-(?:avatar|rig(?:-angles)?|roles-[\w-]+)\.js$/.test(file)) {
            return "pixel-avatar";
          }
          if (
            /\/shared\/(?:town-[\w-]+|office-layout)\.ts$/.test(file)
            || /\/web\/src\/(?:town-(?:engine|pathfinding|ui|stage-pref)|chibi-locomotion|use-map-camera)\.js$/.test(file)
          ) {
            return "pixel-town";
          }
        },
      },
    },
  },
});
