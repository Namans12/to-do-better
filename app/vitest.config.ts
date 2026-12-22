import fs from "fs";
import os from "os";
import path from "path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 10000,
    // Some tests empty the backups and templates folders, so they must never
    // run against the real ./data.
    env: { NODES_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "nodes-todo-data-")) },
  },
});
