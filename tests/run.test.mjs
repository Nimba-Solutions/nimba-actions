import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { stripVTControlCharacters } from 'node:util'

const hub = '00D000000000001AAA'
const version = '04t000000000001AAA'
const fields = {
  'version-id': '1.subscriber_package_version_id', 'version-number': '1.version_number',
  'package-id': '1.package_id', dependencies: '1.dependencies',
}
const values = {
  'version-id': version, 'version-number': '1.4.0.2', 'package-id': '0Ho000000000001AAA',
  dependencies: [{ version_id: version }],
}

function mockCli() {
  const args = process.argv.slice(2)
  writeFileSync('args', JSON.stringify(args))
  if (process.env.NIMBA_FIX !== undefined ||
      (process.env.CHECK_MODEL && process.env.NIMBA_FIX_TRUSTED !== process.env.EXPECT_TRUSTED)) process.exitCode = 1
  if (process.env.CHECK_MODEL) {
    const enabled = process.env.NIMBA_AI_KEY === 'private-value' && process.env.NIMBA_AI_MODE !== 'off'
    const disabled = !process.env.NIMBA_AI_KEY && !process.env.OPENAI_API_KEY && process.env.NIMBA_AI_MODE === 'off'
    if (process.env.CHECK_MODEL === 'on' ? !enabled : !disabled) process.exitCode = 1
  }
  try {
    console.error('private-value')
    const event = row => console.log(JSON.stringify(row))
    event({ event: 'run.start', name: 'private-value' })
    if (process.env.RECOVERY) {
      for (const phase of ['diagnosing', 'diagnosed', 'verifying', 'applied', 'retrying', 'private-value']) {
        event({ event: 'recovery', phase, task: 'private-value', summary: '::error::private-value',
          files: ['private-value'], path: '1/2', attempt: 1 })
      }
    }
    if (process.env.STOP) {
      event({ event: 'recovery', phase: 'diagnosed', path: '2/2', attempt: 1, summary: 'private-value' })
      event({ event: 'recovery', phase: 'stopped', path: '2/2', attempt: 1, summary: process.env.STOP })
    }
    event({ event: 'message', message: '::error::private-value' })
    if (process.env.INVALID) console.log('private-value')
    event({ event: 'step.end', name: 'private-value', path: '1/2', status: 'done', durationMs: 15 })
    if (!process.env.INCOMPLETE) event({
      event: 'run.end', success: !process.env.FAILED, data: { password: 'private-value' },
      outputs: JSON.parse(process.env.MOCK_OUTPUTS ?? '{}'),
    })
    if (process.env.LATE_FAILURE) process.exitCode = 1
  } finally {
    if (args.includes('--delete-org')) writeFileSync('deleted', 'yes')
  }
}

function run(inputs, env = {}, entry = '../src/run.mjs') {
  const cwd = mkdtempSync(join(tmpdir(), 'nimba actions '))
  try {
    const file = join(cwd, 'outputs')
    writeFileSync(file, '')
    const result = spawnSync(process.execPath, [join(import.meta.dirname, entry)], {
      cwd, encoding: 'utf8', env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', GITHUB_OUTPUT: file, GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
        NIMBA_CLI: import.meta.filename, MOCK_CLI: '1', ...inputs, ...env,
      },
    })
    if (result.error) throw result.error
    const log = result.stdout + result.stderr
    const summary = readFileSync(join(cwd, 'summary'), 'utf8')
    assert.doesNotMatch(summary, /private-value/)
    assert.doesNotMatch(log, /private-value/)
    const output = readFileSync(file, 'utf8')
    if (result.status !== 0) {
      assert.match(log, /::error::/)
      assert.equal(output, '')
    }
    const read = name => {
      try { return readFileSync(join(cwd, name), 'utf8') } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    return { status: result.status, log, summary, output, args: JSON.parse(read('args') ?? 'null'), deleted: read('deleted') }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

if (process.env.MOCK_CLI) mockCli()
else {
  const dispatch = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REPOSITORY: 'owner/sample', GITHUB_REF: 'refs/heads/main' }
  const model = { NIMBA_AI_KEY: 'private-value', OPENAI_API_KEY: 'private-value', NIMBA_FIX_TRUSTED: 'stale' }
  test('local runs leave recovery to nimba.yml when fix is omitted', () => {
    const result = run({ INPUT_TASK: 'deploy' }, {
      ...model, CHECK_MODEL: 'on', EXPECT_TRUSTED: 'true', RECOVERY: 'true',
    }, '../run/index.mjs')
    assert.equal(result.status, 0, result.log)
    assert.deepEqual(result.args, ['task', 'run', 'deploy', '--json', '--no-prompt'])
  })

  test('trusted runs honor overrides and remove the inherited trust marker', () => {
    for (const [inputs, flags, enabled] of [
      [{ INPUT_FIX: 'false' }, ['--no-fix'], false],
      [{ INPUT_FIX: 'true' }, ['--fix'], true],
    ]) {
      const result = run({ INPUT_TASK: 'deploy', ...inputs }, {
        ...model, CHECK_MODEL: enabled ? 'on' : 'off',
      }, '../run/index.mjs')
      assert.equal(result.status, 0, result.log)
      assert.deepEqual(result.args.slice(5), flags)
    }
  })

  test('the model restriction overrides explicit and inherited activation', () => {
    for (const inputs of [{}, { INPUT_FIX: 'true' }]) {
      const result = run({ INPUT_TASK: 'deploy', ...inputs }, {
        ...model, CHECK_MODEL: 'off', NIMBA_AI_MODE: 'off',
      }, '../run/index.mjs')
      assert.equal(result.status, 0, result.log)
    }
  })

  test('recovery reports only trusted labels, step numbers and attempts', () => {
    const result = run({ INPUT_FLOW: 'custom_validation', INPUT_FIX: 'true' }, {
      CHECK_MODEL: 'on', NIMBA_AI_KEY: 'private-value', RECOVERY: 'true',
    }, '../run/index.mjs')
    assert.equal(result.status, 0, result.log)
    assert.deepEqual(result.args, ['flow', 'run', 'custom_validation', '--json', '--no-prompt', '--fix'])
    assert.match(stripVTControlCharacters(result.log), /Recovery · Step 1\/2 · Attempt 1 +Retrying task/)
    assert.match(result.summary, /Attempt 1\*\* · Applied correction to the working tree/)
  })

  test('explains only recognized recovery stops and never prints model text', () => {
    for (const [STOP, explanation] of [
      ['The proposed edit did not match the checked-out Apex source or the reported identifier.', /Check the name on the failing line/],
      ['The model declined to propose a fix.', /The model declined to propose a fix/],
      ['The cited locations must identify an eligible Apex implementation.', /did not identify an eligible Apex class/],
      ['No missing Apex identifier to fix.', /Automatic fixes require a missing Apex identifier/],
      ['No fix passed verification.', /No fix passed verification/],
      ['The patch failed the secret check.', /failed the secret check/],
      ['No fix passed verification.\n::error::private-value', /Review the failed step/],
    ]) {
      const result = run({ NIMBA_FLOW: 'ci_validate_source' }, { STOP, FAILED: 'yes' })
      assert.equal(result.status, 1)
      assert.match(result.log, explanation)
      assert.match(result.summary, explanation)
      assert.doesNotMatch(result.summary, /Diagnosis complete/)
    }
  })

  test('uses readable flow titles in logs and summaries', () => {
    for (const [flow, title] of [
      ['ci_test_package', 'Package validation'], ['ci_promote_unlocked', 'Promotion to stable'],
      ['ci_build_unlocked_feature', 'Feature package build'], ['ci_build_unlocked', 'Beta package build'],
      ['custom_validation', 'Custom validation'],
    ]) {
      const { log, summary } = run({ NIMBA_FLOW: flow })
      for (const text of [log, summary]) {
        assert.ok(text.includes(title))
        assert.ok(!text.includes(flow))
      }
    }
  })

  test('ordinary PR runs disable recovery and reject unexpected repairs even on CLI success', () => {
    const env = { ...model, GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', NIMBA_AI_MODE: 'repair',
      CHECK_MODEL: 'off' }
    const inputs = { INPUT_TASK: 'deploy' }
    const ok = run(inputs, env, '../run/index.mjs')
    assert.equal(ok.status, 0, ok.log)
    assert.ok(!ok.args.includes('--fix'))
    assert.equal(run(inputs, { ...env, RECOVERY: 'true' }, '../run/index.mjs').status, 1)
  })

  test('recovery fails closed before CLI execution outside a trusted checkout or for package operations', () => {
    for (const env of [
      ...['pull_request', 'pull_request_target', 'workflow_run', 'push'].map(GITHUB_EVENT_NAME => ({ ...dispatch, GITHUB_EVENT_NAME })),
      dispatch,
      { NIMBA_FIX: 'yes' }, { NIMBA_TASK: 'promote_package_version' }, { NIMBA_TASK: 'create_package_version' },
      { NIMBA_FIX: 'repair' }, { NIMBA_FIX: 'analyze' },
      ...['ci_build_unlocked', 'ci_build_unlocked_feature', 'ci_promote_unlocked', 'ci_test_package']
        .map(NIMBA_FLOW => ({ NIMBA_FLOW, NIMBA_TASK: '' })),
    ]) {
      const result = run({ NIMBA_TASK: 'deploy', NIMBA_FIX: 'true' }, env)
      assert.equal(result.status, 1)
      assert.equal(result.args, null)
    }
  })

  test('restricted contexts ignore YAML, strip credentials and reject explicit fixes', () => {
    for (const context of [
      { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request' },
      dispatch, { INPUT_FLOW: 'ci_build_unlocked' }, { 'INPUT_CAPTURE-FAILURE': 'true' },
    ]) {
      for (const fix of ['', 'false']) {
        const result = run({ INPUT_FLOW: 'ci_validate_source', INPUT_FIX: fix },
          { ...context, ...model, CHECK_MODEL: 'off' }, '../run/index.mjs')
        assert.equal(result.status, 0, result.log)
        assert.deepEqual(result.args.slice(5), [])
      }
      const denied = run({ INPUT_FLOW: 'ci_validate_source', INPUT_FIX: 'true' }, context, '../run/index.mjs')
      assert.equal(denied.args, null)
      assert.equal(denied.status, 1)
    }
  })
  test('the Node action maps GitHub inputs and publishes the selected outputs directly', () => {
    const result = run({
      INPUT_FLOW: 'ci_build_unlocked', INPUT_ORG: 'hub', 'INPUT_PACKAGE-HUB-ID': hub, 'INPUT_DELETE-ORG': 'true',
      INPUT_OPTIONS: '{"build.check":true}', INPUT_OUTPUTS: JSON.stringify(fields),
    }, { MOCK_OUTPUTS: JSON.stringify(values), NIMBA_TASK: 'unrelated' }, '../run/index.mjs')
    assert.equal(result.status, 0, result.log)
    assert.deepEqual(result.args.slice(0, 12), [
      'flow', 'run', 'ci_build_unlocked', '--json', '--no-prompt', '--org', 'hub', '--package-hub-id', hub,
      '--delete-org', '-o', 'build.check=true',
    ])
    assert.equal(result.output, `version-id=${version}\nversion-number=1.4.0.2\npackage-id=${values['package-id']}\ndependencies=${JSON.stringify(values.dependencies)}\n`)
  })
  test('only GitHub PR source validation publishes the Apex count and fix SHA', () => {
    const inputs = { NIMBA_CLI: join(import.meta.dirname, 'sample.mjs'), NIMBA_FLOW: 'ci_validate_source' }
    const pr = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request' }
    assert.equal(run(inputs, pr).output, 'fixed-sha=\napex-passed=147\n')
    assert.equal(run(inputs).output, '')
    assert.equal(run(inputs, dispatch).output, '')
    assert.equal(run({ ...inputs, NIMBA_FLOW: 'ci_test_package' }, pr).output, '')
  })

  test('renders grouped logs and a hierarchical summary without raw messages or org identity', () => {
    const inputs = { NIMBA_CLI: join(import.meta.dirname, 'sample.mjs'), NIMBA_FLOW: 'ci_validate_source' }
    const ok = run(inputs, { GITHUB_ACTIONS: 'true' })
    assert.equal(ok.status, 0, ok.log)
    assert.match(ok.log, /::group::02  Source deployment/)
    assert.doesNotMatch(ok.log + ok.summary, /ci_validate_source|deploy_unmanaged|update_dependencies|config_apextest|run_tests/)
    assert.equal(ok.log.match(/::endgroup::/g).length, 3)
    assert.match(ok.log, /53%/)
    assert.doesNotMatch(ok.log, /54%/)
    assert.match(ok.log, /45 components · 44 created · 1 updated/)
    assert.match(ok.summary, /Dependencies[\s\S]*Update dependencies[\s\S]*Condition not met/)
    assert.match(ok.summary, /^### ✅ Source validation passed in 59s/)
    assert.match(ok.summary, /🧪 \*\*147\*\* Apex tests passed.*📦 \*\*45\*\* components deployed.*44 created · 1 updated[\s\S]*<details>/)
    assert.match(ok.summary, /<strong>Task details<\/strong>.*<sub>8 done · 2 skipped<\/sub>/)
    assert.doesNotMatch(ok.summary, /\| Step |<details open>|^- |^-?\s*[-*] /m)
    const body = ok.summary.split('~~~text\n')[1].split('\n~~~')[0]
    assert.match(body, /01  Dependencies +12ms\n   ✓ Update dependencies/)
    assert.match(body, /\n\n02  Source deployment/)
    assert.doesNotMatch(body, /[`|*]/)
    for (const line of body.split('\n')) {
      if (/\d(m?s)$/.test(line)) assert.equal(line.length, 70, line)
    }
    const bad = run(inputs, { SAMPLE_FAILURE: '1' })
    assert.equal(bad.status, 1)
    assert.match(bad.log, /::error::Deploy metadata · ApexClass AccountService:42:7/)
    assert.equal(bad.log.match(/::error::/g).length, 1)
    assert.equal(bad.log.match(/Undefined variable/g).length, 1)
    assert.match(bad.summary, /^### ❌ Source validation failed.*\n\n> \*\*Failure details\*\*/)
    assert.match(bad.summary, /Undefined variable[\s\S]*<details open>/)
    assert.equal(bad.summary.match(/Undefined variable/g).length, 2)
    assert.doesNotMatch(bad.summary, /components deployed/)
    assert.doesNotMatch(bad.log, /Completed/)
  })
  test('runs a flow with typed overrides, scoped approval and selected package outputs', () => {
    const result = run({
      NIMBA_FLOW: 'ci_build_unlocked', NIMBA_ORG: 'hub', NIMBA_PACKAGE_HUB_ID: hub,
      NIMBA_OPTIONS: JSON.stringify({ 'build.check': true, 'build.names': ['a', 'b'], 'build.name': 'private-value & exit 1' }),
      NIMBA_OUTPUTS: JSON.stringify(fields),
    }, { MOCK_OUTPUTS: JSON.stringify(values) })
    assert.equal(result.status, 0, result.log)
    assert.match(result.log, /Task\s+15ms/)
    assert.match(result.summary, /✓ Task +15ms/)
    assert.match(result.summary, /📦 \*\*Package version 1\.4\.0\.2\*\*.*04t[\s\S]*<details>/)
    assert.deepEqual(result.args, [
      'flow', 'run', 'ci_build_unlocked', '--json', '--no-prompt', '--org', 'hub', '--package-hub-id', hub,
      '-o', 'build.check=true', '-o', 'build.names=["a","b"]', '-o', 'build.name=private-value & exit 1',
      ...Object.entries(fields).flatMap(([alias, field]) => ['--output', alias + '=' + field]),
    ])
    assert.equal(result.output, `version-id=${version}\nversion-number=1.4.0.2\npackage-id=${values['package-id']}\ndependencies=${JSON.stringify(values.dependencies)}\n`)
  })

  test('runs a task without exposing its result', () => {
    const result = run({ NIMBA_TASK: 'query', NIMBA_OPTIONS: '{"limit":3}' })
    assert.equal(result.status, 0, result.log)
    assert.deepEqual(result.args, ['task', 'run', 'query', '--json', '--no-prompt', '-o', 'limit=3'])
    assert.equal(result.output, '')
  })

  test('rejects invalid inputs before starting the CLI', () => {
    for (const inputs of [
      {}, { NIMBA_FLOW: 'x', NIMBA_TASK: 'y' }, { NIMBA_FLOW: 'x', NIMBA_OPTIONS: '[]' },
      { NIMBA_TASK: 'deploy', NIMBA_ORG: '--fix' },
      { NIMBA_TASK: 'x', NIMBA_OUTPUTS: JSON.stringify(fields) }, { NIMBA_FLOW: 'x', NIMBA_OUTPUTS: '{"token":"1.token"}' },
      { NIMBA_TASK: 'ci_build_unlocked', NIMBA_PACKAGE_HUB_ID: hub }, { NIMBA_FLOW: 'x', NIMBA_PACKAGE_HUB_ID: hub },
      { NIMBA_FLOW: 'ci_promote_unlocked', NIMBA_PACKAGE_HUB_ID: 'devhub' },
      { NIMBA_FLOW: 'ci_build_unlocked_feature', NIMBA_PACKAGE_HUB_ID: version },
    ]) {
      const result = run(inputs)
      assert.equal(result.status, 1)
      assert.equal(result.args, null)
    }
  })

  test('waits for scratch cleanup and publishes nothing if any part of the run fails', () => {
    for (const flag of ['INVALID', 'LATE_FAILURE', 'FAILED', 'INCOMPLETE']) {
      const result = run({ NIMBA_FLOW: 'ci_feature', NIMBA_DELETE_ORG: 'true', NIMBA_OUTPUTS: JSON.stringify(fields) },
        { MOCK_OUTPUTS: JSON.stringify(values), [flag]: '1' })
      assert.equal(result.status, 1)
      assert.equal(result.deleted, 'yes')
    }
  })

  test('rejects missing, extra and malformed outputs before writing any', () => {
    for (const outputs of [
      {}, { ...values, extra: 'private-value' }, { ...values, 'version-id': version + '\nkey=value' },
      { ...values, dependencies: [{ version_id: version, token: 'private-value' }] },
      { ...values, dependencies: [{ version_id: 'invalid' }] }, { ...values, 'version-number': 'private-value' },
    ]) {
      const result = run({ NIMBA_FLOW: 'ci_promote_unlocked', NIMBA_PACKAGE_HUB_ID: hub, NIMBA_OUTPUTS: JSON.stringify(fields) },
        { MOCK_OUTPUTS: JSON.stringify(outputs) })
      assert.equal(result.status, 1)
      assert.ok(result.args.includes('--package-hub-id'))
    }
  })
}
