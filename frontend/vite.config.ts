import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

// The backend listens on IPv4 loopback only. The browser's Host header is passed
// on unchanged so that the backend can check it.
const BACKEND_URL = "http://127.0.0.1:8080";

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.png", "icon-16.png", "icon-32.png", "icon-180.png"],
      manifest: {
        name: "Nodes To-Do",
        short_name: "Nodes",
        description: "Synced task planning across desktop and phone.",
        theme_color: "#0f172a",
        background_color: "#020617",
        display: "standalone",
        start_url: "/",
        icons: [
          {
            src: "/icon-192.png",
            sizes: "192x192",
            type: "image/png",
          },
          {
            src: "/icon-512.png",
            sizes: "512x512",
            type: "image/png",
          },
          {
            src: "/icon-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        navigateFallback: "/index.html",
        globPatterns: ["**/*.{js,css,html,svg,png,ico}"],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("@supabase")) return "supabase";
          if (id.includes("framer-motion")) return "motion";
          if (id.includes("lucide-react")) return "icons";
          return "vendor";
        },
      },
    },
  },
  server: {
    port: 3000,
    proxy: {
      "/api": {
        target: BACKEND_URL,
      },
      "/health": {
        target: BACKEND_URL,
      },
    },
  },
  // `npm run preview` serves the production build; without its own proxy it
  // can't reach the local REST backend, so profiling/QA against a real build
  // had to fall back to the dev server (which is much slower).
  preview: {
    port: 4173,
    proxy: {
      "/api": {
        target: BACKEND_URL,
      },
      "/health": {
        target: BACKEND_URL,
      },
    },
  },
});
