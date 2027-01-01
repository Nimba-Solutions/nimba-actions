import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const path = 'force-app/main/default/classes/Example.cls'
const fixed = 'public class Example { Integer counter = 1; Integer count = counter; }\n'
const digest = createHash('sha256').update(fixed).digest('hex')
const repo = 'owner/project'
const oid = 'a'.repeat(40)
const token = 'private-value'
const scenario = process.env.PR_TEST

function mockGithub() {
  const execute = childProcess.execFileSync
  childProcess.execFileSync = (cmd, args, opts) => {
    if (args[1] === 'settings') {
      const request = JSON.parse(opts.input)
      assert.equal(request.manifest, 'fix: true')
      assert.equal(opts.env.NIMBA_AI_KEY, undefined)
      if (scenario === 'endpoint') return JSON.stringify({ provider: 'openai-compatible', endpoint: 'https://other.example', model: 'custom' })
      if (scenario === 'nokey') return JSON.stringify({ provider: 'anthropic', model: 'custom' })
      if (scenario === 'custom') {
        assert.equal(request.model, 'team')
        return JSON.stringify({ provider: 'anthropic', model: request.model })
      }
      return JSON.stringify({ provider: 'local', model: 'qwen3-4b' })
    }
    if (!args[1]?.endsWith('bridge.py')) return execute(cmd, args, opts)
    assert.equal(JSON.parse(opts.input).settings.model, scenario === 'custom' ? 'team' : 'qwen3-4b')
    const { manifest, edits, override } = JSON.parse(opts.input)
    assert.equal(manifest, 'fix: true')
    assert.equal(edits[0].content, fixed)
    assert.equal(opts.env.GITHUB_TOKEN, undefined)
    assert.equal(override, scenario === 'custom' ? 'Use Gitmoji' : '')
    if (scenario === 'unsafe') throw new Error()
    return override ? '🐛 Correct the counter reference' : 'fix(apex): correct missing to counter in Example'
  }
  syncBuiltinESMExports()
  const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH)).pull_request
  globalThis.fetch = async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    assert.equal(options.redirect, 'error')
    const response = data => ({ ok: true, json: async () => data })
    if (url === 'https://api.github.com/graphql') {
      const request = JSON.parse(options.body)
      writeFileSync('.git/mutation', JSON.stringify(request.variables.input))
      if (scenario === 'denied') return response({ errors: [{ message: token }] })
      return response({ data: { createCommitOnBranch: { commit: { oid } } } })
    }
    const endpoint = 'https://api.github.com/repos/' + repo + '/'
    if (url === endpoint + 'pulls/9') {
      if (scenario === 'stale' && existsSync('.git/started')) pr.head.sha = oid
      return response(pr)
    }
    if (url === endpoint + 'branches/feature%2Fexample') {
      return response({ protected: scenario === 'protected', commit: { sha: pr.head.sha } })
    }
    if (url === endpoint + 'collaborators/alice/permission') return response({ permission: scenario === 'reader' ? 'read' : 'write' })
    throw new Error('Unexpected GitHub request')
  }
}

function mockCli() {
  writeFileSync('.git/started', 'yes')
  assert.ok(!Object.values(process.env).includes(token))
  const event = row => console.log(JSON.stringify(row))
  event({ event: 'run.start', kind: 'flow', name: 'ci_validate_source' })
  if (scenario === 'mixed') {
    assert.equal(process.env.NIMBA_FIX_TRUSTED, undefined)
    assert.equal(process.env.NIMBA_AI_MODE, 'off')
  } else {
    assert.equal(process.env.NIMBA_FIX_TRUSTED, 'true')
    assert.equal(process.env.NIMBA_AI_MODEL, scenario === 'custom' ? 'team' : 'qwen3-4b')
    assert.equal(process.env.NIMBA_INLINE_SETTINGS, undefined)
    assert.ok(!Object.values(process.env).includes('provider-secret'))
    assert.ok(!process.argv.includes('--fix'))
    for (const name of ['junit_output', 'json_output']) {
      assert.ok(process.argv.includes('run_tests.' + name + '='))
    }
    if (scenario !== 'clean') {
      writeFileSync(path, scenario === 'tampered' ? fixed + '// other change' : fixed.replaceAll('\n', '\r\n'))
      if (scenario === 'extra') writeFileSync('unrelated', 'unrelated')
      if (scenario === 'state') {
        mkdirSync('.sf')
        writeFileSync('.sf/private-state.json', '{}')
      }
      const file = scenario === 'traversal' ? '../' + path : path
      if (scenario !== 'unreported') event({ event: 'recovery', phase: 'applied', attempt: 1, path: '2',
        files: [file], blobs: scenario === 'missing' ? undefined : { [file]: digest } })
    }
  }
  if (scenario === 'success') {
    event({ event: 'step.start', path: '4', name: 'run_tests' })
    event({ event: 'message', path: '4', message: '1 test passed.' })
    event({ event: 'step.end', path: '4', name: 'run_tests', status: 'done' })
  }
  event({ event: 'run.end', name: 'ci_validate_source', success: scenario !== 'failed' })
  if (scenario === 'late') process.exitCode = 1
}

function fixture(cwd, name) {
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-q')
  mkdirSync(join(cwd, dirname(path)), { recursive: true })
  writeFileSync(join(cwd, path), 'public class Example {}\n')
  writeFileSync(join(cwd, 'nimba.yml'), 'fix: true')
  git('add', path, 'nimba.yml')
  git('commit', '-qm', 'Base')
  const base = git('rev-parse', 'HEAD')
  writeFileSync(join(cwd, path), 'public class Example { Integer counter = 1; Integer count = missing; }\n')
  if (name === 'mixed') writeFileSync(join(cwd, 'unrelated'), 'unrelated')
  git('add', '.')
  git('commit', '-qm', 'Feature')
  const head = git('rev-parse', 'HEAD')
  const merge = git('commit-tree', 'HEAD^{tree}', '-p', base, '-p', head, '-m', 'Test merge')
  git('checkout', '-q', '--detach', merge)
  const user = { login: 'alice', type: 'User' }
  const repository = { full_name: repo, default_branch: 'main' }
  const pr = { user, number: 9, state: 'open', merge_commit_sha: merge,
    head: { repo: name === 'fork' ? { full_name: 'other/project' } : repository, ref: 'feature/example', sha: head },
    base: { repo: repository, ref: 'main', sha: name === 'parents' ? oid : base } }
  const sender = name === 'bot' ? { type: 'Bot', login: 'actor[bot]' } : user
  writeFileSync(join(cwd, '.git/event'), JSON.stringify({ action: 'synchronize', sender, repository, number: 9, pull_request: pr }))
  if (name === 'dirty') writeFileSync(join(cwd, 'dirty'), 'dirty')
  const ref = 'refs/pull/9/merge'
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '', PR_TEST: name,
    GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '123',
    GITHUB_SHA: merge, GITHUB_REF: ref, GITHUB_EVENT_PATH: join(cwd, '.git/event'),
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/' + (name === 'caller' ? 'other' : 'nimba-feature') + '.yml@' + ref,
    GITHUB_ACTOR: sender.login, GITHUB_TRIGGERING_ACTOR: sender.login, GITHUB_STEP_SUMMARY: join(cwd, '.git/summary'),
    GITHUB_OUTPUT: join(cwd, '.git/output'),
    GITHUB_TOKEN: token, GH_TOKEN: token, 'INPUT_FIX-TOKEN': name === 'no-token' ? '' : token,
    NIMBA_AI_MODEL: name === 'custom' ? 'team' : '', NIMBA_AI_KEY: name === 'nokey' ? '' : 'provider-secret',
    'INPUT_FIX-COMMIT-INSTRUCTIONS': name === 'custom' ? 'Use Gitmoji' : '',
    'INPUT_INLINE-PR': 'true', INPUT_FLOW: 'ci_validate_source', INPUT_ORG: 'feature', NIMBA_CLI: import.meta.filename,
  }
  const result = spawnSync(process.execPath, ['--import', import.meta.url, join(import.meta.dirname, '../run/index.mjs')],
    { cwd, env, encoding: 'utf8' })
  const log = result.stdout + result.stderr
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')
  assert.doesNotMatch(log + summary, /private-value|provider-secret/)
  const mutation = join(cwd, '.git/mutation')
  const output = existsSync(env.GITHUB_OUTPUT) ? readFileSync(env.GITHUB_OUTPUT, 'utf8') : ''
  return { head, status: result.status, log, summary, output, started: existsSync(join(cwd, '.git/started')),
    input: existsSync(mutation) && JSON.parse(readFileSync(mutation)) }
}

if (scenario) {
  if (process.argv[1] === import.meta.filename) mockCli()
  else mockGithub()
} else {
  for (const name of ['custom', 'unsafe', 'endpoint', 'nokey']) {
    test('commit instructions · ' + name, t => {
      const cwd = mkdtempSync(join(tmpdir(), 'nimba-pr-'))
      t.after(() => rmSync(cwd, { recursive: true, force: true }))
      const { status, input, log } = fixture(cwd, name)
      assert.equal(status, name === 'custom' ? 0 : 1, log)
      if (name === 'custom') assert.deepEqual(input.message, { headline: '🐛 Correct the counter reference', body: 'nimba-fix: 123 (PR #9)' })
      else assert.equal(input, false)
    })
  }
  for (const name of ['success', 'clean', 'mixed', 'reader', 'bot', 'fork', 'dirty', 'parents', 'caller',
    'protected', 'no-token', 'stale', 'denied', 'failed', 'late', 'traversal', 'missing', 'extra', 'state', 'tampered', 'unreported']) {
    test('inline PR fix · ' + name, t => {
      const cwd = mkdtempSync(join(tmpdir(), 'nimba-pr-'))
      t.after(() => rmSync(cwd, { recursive: true, force: true }))
      const { head, status, log, summary, output, started, input } = fixture(cwd, name)
      if (name === 'state') {
        assert.match(summary, /ignore rules/)
        assert.doesNotMatch(summary + log, /private-state/)
      }
      assert.equal(status, ['success', 'clean', 'mixed'].includes(name) ? 0 : 1, log)
      assert.equal(output, name === 'success' ? 'fixed-sha=' + oid + '\napex-passed=1\n'
        : status === 0 ? 'fixed-sha=\napex-passed=\n'
        : summary.includes('❌ Fix publication failed') ? 'publication-failed=true\n' : '')
      assert.equal(started, !['reader', 'bot', 'fork', 'dirty', 'parents', 'caller', 'protected', 'no-token'].includes(name), log)
      if (name === 'success' || name === 'denied') {
        assert.deepEqual(input, {
          expectedHeadOid: head, branch: { repositoryNameWithOwner: repo, branchName: 'feature/example' },
          fileChanges: { additions: [{ path, contents: Buffer.from(fixed).toString('base64') }] },
          message: { headline: 'fix(apex): correct missing to counter in Example', body: 'nimba-fix: 123 (PR #9)' },
        })
        if (name === 'success') {
          assert.match(log, /::warning::Fixed automatically/)
          assert.match(summary, /^### ⚠️ Fixed automatically · PR #9/)
          assert.doesNotMatch(summary, /✅|Source validation passed|Applied correction to the working tree/)
          assert.doesNotMatch(summary + log, /ci_validate_source|run_tests/)
          for (const text of [log, summary]) {
            for (const sha of [head, oid]) assert.ok(text.includes('https://github.com/' + repo + '/commit/' + sha))
            assert.doesNotMatch(text, /Review the Apex|wait for|approval from a repository writer/)
          }
        } else {
          assert.match(summary, /^### ❌ Fix publication failed/)
          assert.match(summary, /Could not confirm the fix commit/)
          assert.doesNotMatch(summary, /Fixed automatically|Source validation failed/)
        }
      } else assert.equal(input, false)
    })
  }
}
