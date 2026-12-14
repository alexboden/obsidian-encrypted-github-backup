import { loadConfig } from "./config.js";
import { createBackupServer } from "./server.js";

export * from "./config.js";
export * from "./git.js";
export * from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await createBackupServer(config);
  const { host, port } = await app.start();
  console.log(`obsidian-encrypted-github-backup server listening on http://${host}:${port}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await app.stop();
      process.exit(0);
    } catch (err) {
      console.error("Shutdown error:", err instanceof Error ? err.message : err);
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/dist/index.js") || process.argv[1].endsWith("\\dist\\index.js"));

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
