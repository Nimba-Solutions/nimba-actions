import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { serveTurns } from '../../src/fix-turns.mjs'

const env = process.env
const cli = join(env.RUNNER_TEMP, 'tools', 'index.mjs')
const pr = {
  repo: env.GITHUB_REPOSITORY, run: env.GITHUB_RUN_ID, number: 3,
  head: 'a'.repeat(40), base: 'b'.repeat(40), merge: 'c'.repeat(40),
  settings: { provider: 'local', model: 'fixture' }, token: env.GITHUB_TOKEN,
}
// This public test uses synthetic prompts, no credentials and a different key per run.
const key = createHash('sha256').update('fixture-' + pr.run).digest('hex')
const child = spawn('/usr/bin/python3', ['-B', join(import.meta.dirname, 'interrupt.py'), env.PHASE], {
  stdio: ['ignore', 'inherit', 'inherit', 'pipe'], env: { PATH: env.PATH },
})
const [[code]] = await Promise.all([
  once(child, 'close'),
  serveTurns(child.stdio[3], pr, key, { ...env, GITHUB_JOB: 'fixture', NIMBA_CLI: cli }),
])
assert.equal(code, env.PHASE === 'interrupt' ? 27 : 0)
