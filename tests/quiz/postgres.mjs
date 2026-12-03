import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import EmbeddedPostgres from '../../target/pelican-pg/node_modules/embedded-postgres/dist/index.js'

const socket = createServer()
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
const port = socket.address().port
await new Promise(resolve => socket.close(resolve))
const directory = await mkdtemp(join(tmpdir(), 'quiz-postgres-'))
const pg = new EmbeddedPostgres({ databaseDir: directory, user: 'postgres', password: randomUUID(), port, persistent: true, initdbFlags:['--locale=C','--encoding=UTF8'], postgresFlags: ['-h','127.0.0.1'], onLog() {} })
await pg.initialise()
await pg.start()
try {
  const client = pg.getPgClient()
  await client.connect()
  for (const file of ['20261127000000_add_channel_probe.sql','20261130000000_pelican_artwork.sql','20261130010000_pelican_artwork_retention.sql','20261130020000_model_quiz.sql','20261201000000_archive_probe_targets.sql']) {
    await client.query(await readFile(new URL('../../crates/aether-data/adapters/postgres/migrations/' + file,import.meta.url),'utf8'))
  }
  await client.query("INSERT INTO channel_probe_targets(id,kind,channel_id,key_id,endpoint_id,model_name,created_at_unix_secs,updated_at_unix_secs) VALUES ('local','model','channel','key','endpoint','fixture',0,0)")
  const config = {tier:'standard',revision:'test',version:'fixture'}
  const update = 'UPDATE channel_probe_targets SET quiz_config=$3 WHERE id=$1 AND enabled AND quiz_config IS NOT DISTINCT FROM $2'
  assert.equal((await client.query(update,['local',null,config])).rowCount,1)
  assert.equal((await client.query(update,['local',null,config])).rowCount,0)
  await client.end()
  await pg.stop()
  await pg.start()
  const restarted = pg.getPgClient()
  await restarted.connect()
  assert.deepEqual((await restarted.query('SELECT quiz_config FROM channel_probe_targets')).rows[0].quiz_config,config)
  await restarted.query('UPDATE channel_probe_targets SET enabled=false')
  assert.deepEqual((await restarted.query('SELECT quiz_config FROM channel_probe_targets')).rows[0].quiz_config,config)
  await restarted.end()
  console.log('PASS PostgreSQL migrations, existing target default off, optimistic consent update, restart persistence, monitor pause preserves quiz.')
} finally {
  await pg.stop()
  await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:200})
}
