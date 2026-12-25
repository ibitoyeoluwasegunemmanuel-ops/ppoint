/**
 * Database migration runner.
 * Usage: DATABASE_URL=postgres://... node src/scripts/migrateDatabase.js
 * Applies every unapplied SQL file in database/migrations in name order.
 * Each migration file must manage its own transaction.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, '../../../database/migrations');

export const runMigrations = async ({ connectionString = process.env.DATABASE_URL, migrationsDir = DEFAULT_MIGRATIONS_DIR } = {}) => {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run migrations');
  }

  const client = new Client({ connectionString, ssl: process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: true } : undefined });
  await client.connect();

  const applied = [];
  const skipped = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const files = (await fs.readdir(migrationsDir))
      .filter((file) => file.endsWith('.sql'))
      .sort();

    const existing = await client.query('SELECT filename FROM schema_migrations');
    const appliedSet = new Set(existing.rows.map((row) => row.filename));

    for (const file of files) {
      if (appliedSet.has(file)) {
        skipped.push(file);
        continue;
      }

      const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
        applied.push(file);
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // The connection may not be inside a transaction.
        }
        throw new Error(`Migration failed (${file}): ${error.message}`);
      }
    }
  } finally {
    await client.end();
  }

  return { applied, skipped };
};

const isDirectExecution = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectExecution) {
  runMigrations()
    .then((result) => {
      console.log(`Migrations applied: ${result.applied.join(', ') || 'none'}`);
      if (result.skipped.length) {
        console.log(`Already applied: ${result.skipped.join(', ')}`);
      }
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}
