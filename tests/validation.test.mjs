import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reportValidation } from '../src/validation.mjs'

const repo = 'example/project'
const head = 'a'.repeat(40)
const fix = 'b'.repeat(40)
const base = 'c'.repeat(40)
const merge = 'd'.repeat(40)
const context = 'Nimba / Validated revision'
const revision = sha => ({ sha, repo: { full_name: repo } })

function fixture() {
  const env = {
    GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: merge,
    PREPARE: 'success', SCRATCH: 'success', EXECUTE: 'success', CLEANUP: 'success',
    RESULT: 'success', WRITER_PRS: 'true', TEST_PACKAGE: 'false', BUILD: 'skipped', INSTALL: 'skipped'
  }
  const event = { pull_request: { number: 8, head: revision(head), base: { sha: base, ref: 'main' }, state: 'open' } }
  const live = structuredClone(event.pull_request)
  const statuses = []
  const comments = [{ id: 1, user: { login: 'someone' }, body: '<!-- nimba:source-validation -->' }]
  const parents = [{ sha: base }, { sha: head }]
  async function api(path, method, data) {
    if (path === 'pulls/8') return live
    if (path === 'commits/' + merge) return { parents }
    if (path === 'commits/' + fix + '/status?per_page=100') return { statuses: statuses.filter(s => s.path === 'statuses/' + fix) }
    if (path.startsWith('statuses/') && method === 'POST') return statuses.push({ path, ...data })
    if (path === 'issues/8/comments?per_page=100&page=1') return comments
    if (path === 'issues/8/comments' && method === 'POST') {
      return comments.push({ id: 2, user: { login: 'github-actions[bot]' }, ...data })
    }
    if (path === 'issues/comments/2' && method === 'PATCH') return Object.assign(comments[1], data)
    throw new Error(path)
  }
  return { env, live, event, statuses, comments, parents, api, run: (client = api) => reportValidation(env, event, client) }
}

test('the retry leaves the fix pending until a fresh run verifies it and updates the bot comment', async () => {
  const f = fixture()
  f.env.FIXED_SHA = fix
  f.live.head = revision(fix)
  await f.run()
  assert.equal(f.statuses.length, 2)
  assert.deepEqual(f.statuses[0], {
    path: 'statuses/' + head, state: 'failure', context,
    description: 'Feature validation failed. Fixed in bbbbbbb.',
    target_url: 'https://github.com/' + repo + '/commit/' + fix
  })
  assert.equal(f.statuses[1].path, 'statuses/' + fix)
  assert.equal(f.statuses[1].state, 'pending')
  assert.equal(f.statuses[1].context, context)
  assert.match(f.comments[1].body, /Approve workflows/)
  assert.ok(f.comments[1].body.includes(head) && f.comments[1].body.includes(fix))
  f.env.FIXED_SHA = ''
  f.event.pull_request.head = revision(fix)
  f.parents[1].sha = fix
  f.event.sender = { login: 'github-actions[bot]' }
  f.event.action = 'synchronize'
  f.env.GITHUB_RUN_ID = '124'
  await f.run()
  assert.equal(f.statuses.length, 3)
  assert.equal(f.statuses[2].state, 'success')
  assert.equal(f.statuses[2].path, 'statuses/' + fix)
  assert.match(f.statuses[2].target_url, /runs\/124\/attempts\/2$/)
  assert.equal(f.comments.length, 2)
  assert.match(f.comments[1].body, /✅ Nimba automatically fixed a validation failure/)
  assert.match(f.comments[1].body, /The corrected commit passed a fresh validation run\./)
  assert.match(f.comments[1].body, /View automatic fix.*View validation run/)
  assert.doesNotMatch(f.comments[1].body, /Approve workflows|Apex tests|scratch org/)
})

test('a clean package run includes all enabled jobs', async () => {
  const f = fixture()
  Object.assign(f.env, { TEST_PACKAGE: 'true', BUILD: 'success', INSTALL: 'success' })
  await f.run()
  assert.equal(f.statuses[0].state, 'success')
  assert.match(f.comments[1].body, /✅ Nimba · Feature validation passed/)
  assert.doesNotMatch(f.comments[1].body, /automatic fix|Apex tests/i)
})

for (const [build, install, match] of [
  ['failure', 'skipped', /Package build failed/],
  ['cancelled', 'skipped', /Package build cancelled/],
  ['skipped', 'skipped', /Package build incomplete/],
  ['success', 'failure', /installation and tests failed/],
  ['success', 'skipped', /installation and tests incomplete/],
  ['success', 'cancelled', /installation and tests cancelled/],
  ['success', undefined, /installation and tests incomplete/]
]) test('a corrected commit cannot pass with package results ' + build + '/' + install, async () => {
  const f = fixture()
  f.event.sender = { login: 'github-actions[bot]' }
  f.event.action = 'synchronize'
  Object.assign(f.env, { TEST_PACKAGE: 'true', BUILD: build, INSTALL: install })
  await f.run()
  assert.ok(['error', 'failure'].includes(f.statuses[0].state))
  const outcome = f.statuses[0].state === 'failure' ? 'failed' : match.source.includes('cancelled') ? 'cancelled' : 'incomplete'
  assert.equal(f.statuses[0].description, 'Feature validation ' + outcome)
  assert.ok(f.comments[1].body.includes('Nimba · Feature validation ' + outcome + '\n'))
  assert.match(f.comments[1].body, match)
  assert.doesNotMatch(f.comments[1].body, /✅|passed a fresh validation/)
})

for (const [env, match] of [
  [{ PREPARE: 'failure' }, /Setup failed/],
  [{ SCRATCH: 'failure' }, /Scratch org creation failed/],
  [{ EXECUTE: 'skipped' }, /Source validation failed/],
  [{ EXECUTE: 'failure', PUBLICATION_FAILED: 'true' }, /Fix publication failed/],
  [{ CLEANUP: 'failure' }, /abandoned scratch org/],
  [{ RESULT: 'cancelled' }, /cancelled/],
  [{ CLEANUP: 'skipped' }, /incomplete/]
]) test('no passing status for ' + JSON.stringify(env), async () => {
  const f = fixture()
  Object.assign(f.env, env)
  await f.run()
  assert.ok(['failure', 'error'].includes(f.statuses[0].state))
  const outcome = f.statuses[0].state === 'failure' ? 'failed' : match.source.includes('cancelled') ? 'cancelled' : 'incomplete'
  assert.equal(f.statuses[0].description, 'Feature validation ' + outcome)
  assert.ok(f.comments[1].body.includes('Nimba · Feature validation ' + outcome + '\n'))
  assert.match(f.comments[1].body, match)
})

test('ignore closed, fork, stale head or base', async t => {
  const log = t.mock.method(console, 'log', () => {})
  for (const change of [
    f => { f.live.state = 'closed' },
    f => { f.event.pull_request.head.repo.full_name = 'fork/project' },
    f => { f.live.head.sha = fix },
    f => { f.live.base.sha = fix },
    f => { f.env.FIXED_SHA = fix },
  ]) {
    const f = fixture()
    change(f)
    const before = f.statuses.length
    await f.run()
    assert.equal(f.statuses.length, before)
    assert.equal(f.comments.length, 1)
  }
  assert.equal(log.mock.callCount(), 4)
  for (const call of log.mock.calls) assert.match(call.arguments[0], /^::notice::/)
})

test('late report records the original failure without overwriting a verified fix', async () => {
  const f = fixture()
  f.env.FIXED_SHA = fix
  f.live.head.sha = fix
  f.statuses.push({ path: 'statuses/' + fix, context, state: 'success' })
  await f.run()
  assert.equal(f.statuses.length, 2)
  assert.equal(f.statuses[1].path, 'statuses/' + head)
  assert.equal(f.statuses[1].state, 'failure')
  assert.equal(f.comments.length, 1)
})

test('refuse to certify the wrong merge parents or continue after a status write error', async () => {
  const f = fixture()
  f.parents[1].sha = fix
  await assert.rejects(f.run(), /merge revision/)
  f.parents[1].sha = head
  await assert.rejects(f.run((path, ...args) => {
    if (path.startsWith('statuses/')) throw new Error('forbidden')
    return f.api(path, ...args)
  }), /forbidden/)
  assert.equal(f.statuses.length, 0)
  assert.equal(f.comments.length, 1)
})

test('comment failure preserves the status', async t => {
  const log = t.mock.method(console, 'log', () => {})
  const f = fixture()
  await f.run((path, ...args) => {
    if (path.startsWith('issues/')) throw new Error('forbidden')
    return f.api(path, ...args)
  })
  assert.equal(f.statuses[0].state, 'success')
  assert.equal(log.mock.callCount(), 1)
  assert.match(log.mock.calls[0].arguments[0], /^::warning::.*pull-requests: write/)
})
