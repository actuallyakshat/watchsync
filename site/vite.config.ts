import { rm } from "node:fs/promises";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// GitHub Pages serves docs/ on main, at /watchsync/. docs/join/ is the invite
// page and isn't built here, so the build must never empty docs/: it clears
// only the folder it owns.
const out = new URL("../docs/", import.meta.url);

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    {
      name: "clear-own-assets",
      apply: "build",
      buildStart: () => rm(new URL("assets/", out), { recursive: true, force: true }),
    },
  ],
  build: { target: "es2022", outDir: "../docs", emptyOutDir: false, modulePreload: false },
});
