import { defineConfig } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Never the real ./data: the tests create groups, tasks and templates.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nodes-todo-e2e-"));

export default defineConfig({
  testDir: "./e2e",
  testIgnore: "**/*.supabase.spec.ts",
  timeout: 60_000,
  use: {
    baseURL: "http://127.0.0.1:3000",
    trace: "on-first-retry",
  },
  webServer: [
    {
      command: "npm run dev -- --host 127.0.0.1 --port 3000",
      url: "http://127.0.0.1:3000",
      cwd: __dirname,
      env: {
        ...process.env,
        VITE_SUPABASE_URL: "",
        VITE_SUPABASE_ANON_KEY: "",
        VITE_E2E: "true",
      },
      reuseExistingServer: false,
      timeout: 120_000,
    },
    {
      command: "npm run dev",
      url: "http://127.0.0.1:8080/health",
      cwd: path.resolve(__dirname, "../app"),
      env: { ...process.env, NODES_DATA_DIR: dataDir },
      // A server that is already running holds real tasks. Stop it first.
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
