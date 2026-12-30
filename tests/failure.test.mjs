import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Capture, safePath, sourceFlow } from '../src/evidence.mjs'
import { finalize, resolveTracked } from '../src/failure.mjs'

const path = 'classes/ContactMethodsTest.cls'
const diagnostic = { code: 'DEPLOY_FAILED', component: 'ContactMethodsTest', missingSymbol: 'AbsentField__c', location: { path, line: 12 } }
const start = { event: 'run.start', kind: 'flow', name: sourceFlow }
const failed = { event: 'step.end', kind: 'task', path: '2/2', name: 'deploy', status: 'failed',
  diagnostic: [diagnostic, diagnostic], reason: 'private-value' }
const end = { event: 'run.end', name: sourceFlow, success: false, data: { password: 'private-value' } }
const context = {
  GITHUB_RUN_ID: '132', GITHUB_RUN_ATTEMPT: '3', GITHUB_REPOSITORY: 'owner/app',
  GITHUB_SHA: 'a'.repeat(40), NIMBA_BASE_SHA: 'b'.repeat(40), NIMBA_HEAD_SHA: 'c'.repeat(40),
  NIMBA_PREPARE: 'success', NIMBA_SCRATCH: 'success', NIMBA_EXECUTE: 'failure', NIMBA_CLEANUP: 'success',
}

test('a dispatched feature reports the merge it tested and the PR head that triggered it', async () => {
  const report = await finalize({ ...context, GITHUB_SHA: context.NIMBA_HEAD_SHA,
    NIMBA_TESTED_SHA: context.GITHUB_SHA, NIMBA_SCRATCH: 'failure' })
  assert.deepEqual(report.revision, { base: context.NIMBA_BASE_SHA, head: context.NIMBA_HEAD_SHA, tested: context.GITHUB_SHA })
})

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'nimba failure '))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', ...context, RUNNER_TEMP: cwd,
    GITHUB_OUTPUT: join(cwd, 'out'), INPUT_FLOW: sourceFlow, 'INPUT_CAPTURE-FAILURE': 'true', NIMBA_CLI: join(cwd, 'cli.mjs'),
  }
  function invoke(script, status) {
    const entry = script === 'run' ? '../run/index.mjs' : '../src/failure.mjs'
    const result = spawnSync(process.execPath, [join(import.meta.dirname, entry)], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /private-value/)
  }
  function execute(events, status = 1) {
    writeFileSync(env.NIMBA_CLI, 'console.log(' + JSON.stringify(events.map(row => typeof row === 'string' ? row : JSON.stringify(row)).join('\n')) + '); process.exitCode = ' + status)
    invoke('run', status)
  }
  return { execute, env, invoke, file: join(cwd, 'nimba-source-132-3.json') }
}

test('failed task survives cleanup, with no parent or duplicate errors, org data or raw messages', t => {
  const { execute, env, invoke, file } = fixture(t)
  execute([start, { event: 'org', username: 'private-value' }, failed, { ...failed, kind: 'flow', path: '2' }, end])
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private-value/)
  env.NIMBA_CLEANUP = 'failure'
  invoke('failure', 0)
  const output = readFileSync(env.GITHUB_OUTPUT, 'utf8').trim()
  assert.match(output, /^path=.*failure\.json$/)
  const json = readFileSync(output.slice(5), 'utf8')
  assert.ok(Buffer.byteLength(json) <= 65536)
  assert.deepEqual(JSON.parse(json), {
    version: 1, run: { repository: 'owner/app', id: '132', attempt: 3, job: 'source' },
    revision: { base: context.NIMBA_BASE_SHA, head: context.NIMBA_HEAD_SHA, tested: context.GITHUB_SHA },
    flow: sourceFlow, outcome: 'failed', cleanup: 'failed',
    evidence: [
      { id: 'E1', phase: 'execution', step: '2/2', task: 'deploy', code: 'DEPLOY_FAILED', component: 'ContactMethodsTest', missingSymbol: 'AbsentField__c' },
      { id: 'E2', phase: 'cleanup', code: 'SCRATCH_DELETE_FAILED' },
    ],
  })
})

test('finalization resolves the deployment location against the tested commit', t => {
  const { execute, env, invoke } = fixture(t)
  const cwd = env.RUNNER_TEMP
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  git('init', '-q', '--object-format=sha1')
  const full = 'force-app/main/default/' + path
  mkdirSync(join(cwd, 'force-app/main/default/classes'), { recursive: true })
  writeFileSync(join(cwd, full), '\n'.repeat(11) + 'AbsentField__c;\n')
  git('add', full)
  env.GITHUB_SHA = git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit-tree', git('write-tree'), '-m', 'Source under test')
  git('read-tree', '--empty')
  rmSync(join(cwd, full))
  execute([start, failed, end])
  invoke('failure', 0)
  const output = readFileSync(env.GITHUB_OUTPUT, 'utf8').trim()
  const report = JSON.parse(readFileSync(output.slice(5), 'utf8'))
  assert.equal(report.revision.tested, env.GITHUB_SHA)
  assert.deepEqual(report.evidence[0].location, { path: full, line: 12 })
})

test('generic task failure retains only the task and step identity', async t => {
  const { execute, env } = fixture(t)
  execute([start, { ...failed, path: '1/1', name: 'update_dependencies', diagnostic: [{ code: 'TASK_FAILED' }] }, end])
  const report = await finalize(env)
  assert.equal(report.outcome, 'failed')
  assert.deepEqual(JSON.parse(JSON.stringify(report.evidence)), [
    { id: 'E1', phase: 'execution', step: '1/1', task: 'update_dependencies', code: 'TASK_FAILED' },
  ])
})

test('invalid diagnostics discard evidence without changing a successful run', async t => {
  const { execute, env, file } = fixture(t)
  const bad = { ...failed, diagnostic: [{ code: 'TASK_FAILED', message: 'private-value' }] }
  execute([start, bad, { ...failed, status: 'done', diagnostic: undefined }, { ...end, success: true }], 0)
  assert.equal(existsSync(file), false)
  execute([start, bad, failed, end])
  assert.equal(existsSync(file), false)
  assert.equal((await finalize(env)).outcome, 'incomplete')
})

test('source validation only, explicitly enabled and with a complete event stream', async t => {
  const { execute, env, file } = fixture(t)
  for (const [flow, flag, events] of [
    [sourceFlow, 'false', [start, failed, end]], ['ci_build_unlocked', 'true', [start, failed, end]],
    [sourceFlow, 'true', [start, failed]], [sourceFlow, 'true', [start, failed, end, end]],
    [sourceFlow, 'true', [start, failed, 'malformed', end]], [sourceFlow, 'true', [start, { ...failed, diagnostic: [] }, end]],
  ]) {
    env.INPUT_FLOW = flow
    env['INPUT_CAPTURE-FAILURE'] = flag
    execute(events)
    assert.equal(existsSync(file), false)
    assert.equal((await finalize(env)).outcome, 'incomplete')
  }
})

test('setup and cleanup failures need neither authentication nor task evidence', async () => {
  const setup = await finalize({ ...context, NIMBA_PREPARE: 'failure', NIMBA_SCRATCH: 'skipped', NIMBA_EXECUTE: 'skipped', NIMBA_CLEANUP: 'skipped' })
  assert.equal(setup.cleanup, 'unneeded')
  assert.equal(setup.evidence[0].code, 'PREPARE_FAILED')
  const scratch = await finalize({ ...context, NIMBA_SCRATCH: 'failure', NIMBA_EXECUTE: 'skipped', NIMBA_CLEANUP: 'failure' })
  assert.deepEqual(scratch.evidence.map(f => f.code), ['SCRATCH_CREATE_FAILED', 'SCRATCH_DELETE_FAILED'])
  const cleanup = await finalize({ ...context, NIMBA_EXECUTE: 'success', NIMBA_CLEANUP: 'failure' })
  assert.deepEqual(cleanup.evidence.map(f => f.code), ['SCRATCH_DELETE_FAILED'])
  assert.equal(await finalize({ ...context, NIMBA_EXECUTE: 'success' }), undefined)
  await assert.rejects(finalize({ ...context, GITHUB_SHA: 'invalid' }))
})

test('match only normalized, unambiguous tracked locations', () => {
  const full = 'force-app/main/default/' + path
  assert.equal(resolveTracked([full], path), full)
  assert.equal(resolveTracked([full, 'src/' + path], path), undefined)
  assert.equal(resolveTracked(['other' + path], path), undefined)
  for (const bad of ['../x', '/tmp/x', 'x//y', 'C:/x', 'x\\y', 'x/./y', '.git/config', 'x/../y', 'x\ny']) {
    assert.equal(safePath(bad), false)
  }
})

test('reject malformed and oversized diagnostics even when the temporary file is replaced', async t => {
  const { env, file } = fixture(t)
  for (const facts of [[], Array(33).fill(diagnostic), [{ code: 'TASK_FAILED', secret: 'private-value' }],
    [{ code: 'BAD' }], [{ ...diagnostic, component: '00D000000000000AAA' }], [{ ...diagnostic, location: { path: '../x' } }],
    [{ ...diagnostic, missingSymbol: 'Variable does not exist: X' }], [{ code: 'TESTS_FAILED', missingSymbol: 'X' }],
    [{ ...diagnostic, component: 'eyJabc.abc.abc' }], [{ ...diagnostic, location: { path: 'classes/5Aepsecret.cls' } }],
    [{ ...diagnostic, location: { path, line: -1 } }], [{ code: 'TESTS_FAILED', test: 'ghp_secret.test' }]]) {
    const capture = new Capture()
    capture.event(start, 100)
    assert.throws(() => capture.event({ ...failed, diagnostic: facts }, 200))
    writeFileSync(file, JSON.stringify({ step: '4', task: 'run_tests', facts }))
    assert.equal((await finalize(env)).outcome, 'incomplete')
  }
  writeFileSync(file, ' '.repeat(65537) + '{"step":"4","facts":[{"code":"TASK_FAILED"}]}')
  assert.equal((await finalize(env)).outcome, 'incomplete')
})

test('retain 32 primary test failures and record cleanup separately', async t => {
  const { execute, env } = fixture(t)
  const facts = Array.from({ length: 32 }, (_, i) => ({ code: 'TESTS_FAILED', test: 'ContactMethodsTest.method' + i }))
  execute([start, { ...failed, path: '4', name: 'run_tests', diagnostic: facts }, end])
  const report = await finalize({ ...env, NIMBA_CLEANUP: 'failure' })
  assert.equal(report.evidence.length, 32)
  assert.equal(report.evidence[31].test, facts[31].test)
  assert.equal(report.cleanup, 'failed')
})
