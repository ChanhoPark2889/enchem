import fs from "fs/promises";
import path from "path";
import sqlite3 from "sqlite3";
import { open } from "sqlite";

async function ensureMigrationsTable(db) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

async function getMigrationFiles(migrationsDir) {
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.m?js$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export async function runMigrationsOnDb(db, { migrationsDir }) {
  await ensureMigrationsTable(db);
  const files = await getMigrationFiles(migrationsDir);

  let appliedCount = 0;
  for (const file of files) {
    const existing = await db.get("SELECT 1 FROM schema_migrations WHERE name = ?", [file]);
    if (existing) continue;

    const fullPath = path.join(migrationsDir, file);
    const mod = await import(`file://${fullPath.replace(/\\/g, "/")}`);
    if (!mod || typeof mod.up !== "function") {
      throw new Error(`Migration "${file}" must export async function up(db).`);
    }

    await db.exec("BEGIN");
    try {
      await mod.up(db);
      await db.run("INSERT INTO schema_migrations (name) VALUES (?)", [file]);
      await db.exec("COMMIT");
      appliedCount += 1;
      console.log(`[migrate] applied ${file}`);
    } catch (err) {
      await db.exec("ROLLBACK");
      throw err;
    }
  }

  console.log(`[migrate] completed (applied: ${appliedCount}, total: ${files.length})`);
}

export async function runMigrations({
  dbPath = process.env.DB_PATH || "./assets.db",
  migrationsDir = path.resolve(process.cwd(), "migrations"),
} = {}) {
  const db = await open({
    filename: dbPath,
    driver: sqlite3.Database,
  });
  try {
    await db.exec("PRAGMA foreign_keys = ON;");
    await runMigrationsOnDb(db, { migrationsDir });
  } finally {
    await db.close();
  }
}
