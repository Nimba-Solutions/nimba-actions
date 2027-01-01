// Run after setup in a checkout with access to the private CLI release.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const cli = process.env.NIMBA_CLI
const version = process.argv[2]
assert.ok(cli && isAbsolute(cli), 'Run the setup action first.')
assert.ok(version, 'Supply the expected CLI version.')

const home = mkdtempSync(join(tmpdir(), 'nimba action '))
const cwd = join(home, 'project')
const action = join(import.meta.dirname, '../run/index.mjs')
const env = {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
  CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_REPOSITORY: 'example/demo', NIMBA_CLI: cli,
}

function node(args, vars = {}, status = 0) {
  const result = spawnSync(process.execPath, args, {
    cwd, windowsHide: true, env: { ...env, ...vars }, encoding: 'utf8', timeout: 60_000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, status, result.stdout + result.stderr)
  return result.stdout
}

const daemon = (...args) => JSON.parse(node([cli, 'daemon', ...args]))
function execute(kind, name, expected) {
  const summary = join(home, name + '.md')
  const output = join(home, name + '.txt')
  const log = node([action], {
    ['INPUT_' + kind]: name, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output,
    GITHUB_ACTION: 'run_' + name, 'INPUT_FIX-TOKEN': 'synthetic-private-token',
  }, expected)
  const markdown = readFileSync(summary, 'utf8')
  assert.match(markdown, expected ? /^### ❌/ : /^### ✅/)
  if (expected) assert.match(markdown, /requested name in nimba\.yml/)
  assert.doesNotMatch(markdown + log, /synthetic-private/)
}

try {
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'nimba.yml'), [
    'tasks:',
    '  hello: { class_path: nimba.LogLine, options: { line: synthetic-private-message } }',
    'flows:',
    '  demo: { steps: { 1: { task: hello } } }',
  ].join('\n'))
  assert.equal(node([cli, '--version']).trim(), version)
  execute('TASK', 'hello', 0)
  execute('FLOW', 'missing', 1)
  const runs = daemon('list')
  assert.deepEqual(runs.map(r => [r.label, r.state]), [['flow missing', 'failed'], ['task hello', 'succeeded']])
  assert.equal(daemon('stop').running, false)
  execute('FLOW', 'demo', 0)
  const [restarted, ...prior] = daemon('list')
  assert.equal(restarted.label, 'flow demo')
  assert.equal(restarted.state, 'succeeded')
  assert.deepEqual(prior, runs)
  assert.equal(new Set([restarted.id, ...prior.map(r => r.id)]).size, 3)
} finally {
  try {
    if (daemon('status').running) daemon('stop')
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
}
