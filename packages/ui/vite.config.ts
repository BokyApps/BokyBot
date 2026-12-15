import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: "dist",
    // Keep bundled @fontsource-variable .woff2 subsets as separate files so Vite never
    // inlines them as data: URIs that violate the Hub's strict `font-src 'self'` CSP.
    assetsInlineLimit: 0,
  },
});
