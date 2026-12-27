import { runPostgresMigrations } from './postgres-runner.js';

/** Test-only staged upgrade helper. Do not export from the core package entry point. */
export async function migratePostgresThroughForTest(connectionString: string, throughMigration: string): Promise<void> {
	await runPostgresMigrations(connectionString, throughMigration);
}
