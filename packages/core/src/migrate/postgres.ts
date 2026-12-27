import { runPostgresMigrations } from './postgres-runner.js';

/** Apply every pending PostgreSQL migration. Production callers cannot request a cutoff. */
export async function migratePostgres(): Promise<void> {
	await runPostgresMigrations(process.env.DATABASE_URL);
}
