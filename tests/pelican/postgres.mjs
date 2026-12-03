import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import EmbeddedPostgres from '../../target/pelican-pg/node_modules/embedded-postgres/dist/index.js'

const socket = createServer()
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
const port = socket.address().port
await new Promise(resolve => socket.close(resolve))
const password = randomUUID()
const dir = await mkdtemp(join(tmpdir(), 'pelican-postgres-'))
const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password, port, persistent: true, initdbFlags:['--locale=C','--encoding=UTF8'], postgresFlags: ['-h','127.0.0.1'], onLog() {} })
await pg.initialise()
await pg.start()
try {
  const client = pg.getPgClient()
  await client.connect()
  for (const file of ['20261127000000_add_channel_probe.sql','20261130000000_pelican_artwork.sql','20261130010000_pelican_artwork_retention.sql','20261130020000_model_quiz.sql','20261201000000_archive_probe_targets.sql']) {
    await client.query(await readFile(new URL('../../crates/aether-data/adapters/postgres/migrations/' + file,import.meta.url),'utf8'))
  }
  await client.end()
  const databaseUrl = 'postgres://postgres:' + password + '@127.0.0.1:' + port + '/postgres'
  for (const name of ['pelican_claim_survives_reconnect_and_serializes_triggers', 'enrollment_preserves_existing_target_and_rolls_back_on_error']) {
    const command = process.env.PELICAN_PG_TEST_BIN || 'cargo'
    const args = process.env.PELICAN_PG_TEST_BIN ? [name, '--ignored'] : ['test', '--offline', '-p', 'aether-data-postgres', '--lib', name, '--', '--ignored']
    const test = spawn(command, args, { stdio: 'inherit', env: { ...process.env, AETHER_TEST_DATABASE_URL: databaseUrl } })
    assert.equal(await new Promise((resolve, reject) => { test.once('exit', resolve); test.once('error', reject) }), 0)
  }
  await pg.stop()
  await pg.start()
  const restarted = pg.getPgClient()
  await restarted.connect()
  const result = await restarted.query("SELECT count(*)::int AS claims FROM pelican_generation_claims WHERE claimed_at > now() - interval '24 hours'")
  assert.equal(result.rows[0].claims,1)
  assert.equal((await restarted.query("SELECT count(*)::int AS runs FROM channel_probe_runs WHERE kind='pelican'")).rows[0].runs,1)
  await restarted.end()
  console.log('PostgreSQL restart preserved the single claim and its run.')
} finally {
  await pg.stop()
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
