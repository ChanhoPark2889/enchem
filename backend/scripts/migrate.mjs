import path from "path";
import { fileURLToPath } from "url";
import { runMigrations } from "../db/migrations.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.join(__dirname, "..");

runMigrations({
  dbPath: process.env.DB_PATH || path.join(backendRoot, "assets.db"),
  migrationsDir: path.join(backendRoot, "migrations"),
}).catch((err) => {
  console.error("[migrate] failed", err);
  process.exit(1);
});
