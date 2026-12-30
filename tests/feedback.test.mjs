import { test } from 'node:test'
import assert from 'node:assert/strict'
import { feedback } from '../src/feedback.mjs'

const env = { ATTEMPT: '1', LIMIT: '2', GITHUB_SHA: 'base', TESTED: 'merge' }
test('return only fresh Apex deployment evidence inside the allowed attempts', async () => {
  const record = { outcome: 'failed', evidence: [{ code: 'DEPLOY_FAILED', location: { path: 'Example.cls' } }] }
  assert.deepEqual(JSON.parse(await feedback(env, async input => {
    assert.equal(input.GITHUB_SHA, 'merge')
    assert.equal(input.NIMBA_BASE_SHA, 'base')
    return record
  })), record)
  for (const limit of [4, 17, 1234567]) {
    const check = n => feedback({ ...env, ATTEMPT: String(n), LIMIT: String(limit) }, async () => record)
    assert.deepEqual(JSON.parse(await check(limit - 1)), record)
    await assert.rejects(check(limit), /limit/)
  }
  for (const ATTEMPT of ['2', '3', '0', 'x']) {
    await assert.rejects(feedback({ ...env, ATTEMPT }, async () => record), /limit/)
  }
  for (const evidence of [[], [{code:'TESTS_FAILED'}], [{code:'DEPLOY_FAILED'}]]) {
    await assert.rejects(feedback(env, async () => ({ ...record, evidence })), /No eligible/)
  }
})
