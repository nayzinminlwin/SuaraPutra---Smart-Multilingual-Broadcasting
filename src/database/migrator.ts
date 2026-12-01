import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Logger } from 'pino';
import { MigrationError } from '../shared/errors.js';
import { DatabaseClient } from './client.js';

const migrationDirectory = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const sourceMigrationDirectory = join(process.cwd(), 'src', 'database', 'migrations');

export class MigrationRunner {
  constructor(
    private readonly client: DatabaseClient,
    private readonly logger?: Logger,
    private readonly migrationsDir = migrationDirectory
  ) {}

  migrate(): void {
    try {
      const directory = existsSync(this.migrationsDir)
        ? this.migrationsDir
        : this.migrationsDir === migrationDirectory
          ? sourceMigrationDirectory
          : this.migrationsDir;
      const migrations = readdirSync(directory).filter((file) => file.endsWith('.sql')).sort();
      if (migrations.length === 0) throw new Error(`No SQL migrations found in ${directory}`);
      const hasMigrationTable = Boolean(this.client.database.prepare(`
        SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'
      `).get());
      const applied = hasMigrationTable
        ? this.client.prepare('SELECT version FROM _migrations ORDER BY version')
            .all() as Array<{ version: string }>
        : [];
      const pending = migrations.filter((file) =>
        !applied.some((row) => row.version === file.slice(0, -'.sql'.length))
      );
      if (pending.length > 0) this.createPreMigrationBackup();

      this.client.exec(`
        CREATE TABLE IF NOT EXISTS _migrations (
          version TEXT PRIMARY KEY,
          applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
      `);
      for (const file of migrations) {
        const version = file.slice(0, -'.sql'.length);
        this.logger?.info({ migration: version }, 'Discovered database migration');
        if (applied.some((row) => row.version === version)) continue;
        const sql = readFileSync(join(directory, file), 'utf8');
        this.client.transaction(() => {
          this.client.exec(sql);
          this.client.prepare('INSERT INTO _migrations (version) VALUES (?)').run(version);
        });
      }
    } catch (error) {
      throw new MigrationError('SQLite migration failed', { cause: error });
    }
  }

  private createPreMigrationBackup(): void {
    if (this.client.database.memory) {
      this.logger?.warn('Skipping pre-migration backup for in-memory SQLite database');
      return;
    }

    const databasePath = resolve(this.client.database.name);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    let backupPath = `${databasePath}.backup-${timestamp}.sqlite`;
    let suffix = 1;
    while (existsSync(backupPath)) {
      backupPath = `${databasePath}.backup-${timestamp}-${suffix}.sqlite`;
      suffix += 1;
    }

    const escapedPath = backupPath.replace(/'/g, "''");
    this.client.database.exec(`VACUUM INTO '${escapedPath}'`);
    this.logger?.info({ backupPath }, 'Created pre-migration SQLite backup');
  }
}
