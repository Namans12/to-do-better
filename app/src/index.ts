import path from "path";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { getDb, closeDb } from "./db/connection.js";
import { startAutoPurgeScheduler } from "./routes/trash.js";
import { dataDir } from "./lib/dataDir.js";
import { readServerConfig } from "./lib/serverConfig.js";

const PORT = 8080;
const config = readServerConfig(process.env);

// Run migrations on startup to ensure tables exist
runMigrations();

// Initialize the database connection (sets pragmas, verifies connection)
const { sqlite } = getDb();
console.log(`Database connected at ${path.join(dataDir(), "todos.db")}`);
console.log(`WAL mode: ${sqlite.pragma("journal_mode", { simple: true })}`);

const app = createApp(undefined, { allowedHosts: config.allowedHosts });

console.log(`Nodes To-Do server starting on port ${PORT}...`);

serve({
  fetch: app.fetch,
  hostname: config.host,
  port: PORT,
});

console.log(`Server running at http://localhost:${PORT}`);
if (config.exposed) {
  console.warn(
    `Warning: listening on ${config.host}. There is no login, so anyone who can reach this computer over the network can read and change your tasks.`
  );
}

// Start auto-purge scheduler (runs on startup + every 6 hours)
const purgeIntervalId = startAutoPurgeScheduler();
console.log("Auto-purge scheduler started (runs every 6 hours)");

// Graceful shutdown
function gracefulShutdown() {
  console.log("\nShutting down gracefully...");
  clearInterval(purgeIntervalId);
  closeDb();
  process.exit(0);
}

process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);
