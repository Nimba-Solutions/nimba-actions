import test from 'node:test'
import assert from 'node:assert/strict'
import { createTurns, sessionFor } from '../src/fix-turns.mjs'

const secret = 'ab'.repeat(32)
const pr = { repo: 'org/r', number: 3, head: 'head', base: 'base', merge: 'merge', run: '12',
  settings: { provider: 'local', model: 'fixture' } }
const env = { GITHUB_JOB: 'source', GITHUB_REPOSITORY_ID: '7', NIMBA_FIX_RUNTIME: 'hash' }
test('only a rerun of the same workflow, revision and model shares a session', () => {
  const expected = sessionFor(pr, env)
  assert.equal(sessionFor(pr, { ...env, GITHUB_RUN_ATTEMPT: '2' }), expected)
  for (const key of ['repo', 'number', 'head', 'base', 'merge', 'run'])
    assert.notEqual(sessionFor({ ...pr, [key]: 'changed' }, env), expected)
  for (const key of ['provider', 'endpoint', 'model'])
    assert.notEqual(sessionFor({ ...pr, settings: { ...pr.settings, [key]: 'changed' } }, env), expected)
  for (const key of ['GITHUB_REPOSITORY_ID', 'GITHUB_WORKFLOW_REF', 'GITHUB_JOB', 'NIMBA_FIX_RUNTIME'])
    assert.notEqual(sessionFor(pr, { ...env, [key]: 'changed' }), expected)
})

test('Flowkit restores only matching completions and rejects altered checkpoints', {
  skip: !process.env.NIMBA_TEST_CLI,
}, async () => {
  const records = new Map()
  const store = { read: name => records.get(name), write: (name, bytes) => records.set(name, bytes) }
  const config = { ...env, NIMBA_CLI: process.env.NIMBA_TEST_CLI, RUNNER_TEMP: process.env.RUNNER_TEMP }
  const request = 'f'.repeat(64)
  const answer = Buffer.from('sensitive response').toString('base64')
  const start = () => createTurns(pr, config, secret, store)
  let turns = await start()
  assert.equal(await turns.lookup(request), null)
  await turns.save(answer)
  await turns.close()
  const [bytes] = records.values()
  assert.ok(!bytes.includes('sensitive response'))
  turns = await start()
  assert.equal(await turns.lookup(request), answer)
  assert.equal(await turns.lookup(request), null)
  await turns.close()
  turns = await start()
  assert.equal(await turns.lookup('1'.repeat(64)), null)
  await turns.close()
  bytes[15] ^= 1
  turns = await start()
  await assert.rejects(turns.lookup(request))
  await turns.close()
  await assert.rejects(createTurns(pr, config, 'weak', store))
})
