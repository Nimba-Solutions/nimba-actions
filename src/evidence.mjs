import { constants, open, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const sourceFlow = 'ci_validate_source'
export const maxBytes = 64 * 1024
export const maxFacts = 32
const tasks = new Set(['deploy', 'deploy_pre', 'deploy_post', 'update_dependencies', 'run_tests',
  'unschedule_apex', 'uninstall_packaged_incremental', 'snapshot_changes', 'update_admin_profile'])

function check(ok) {
  if (!ok) throw new Error('Invalid source diagnostics.')
}

function fields(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => keys.includes(k)))
}

const sensitive = /00D[a-z\d]{12}|\bgh[a-z]_|github_pat_|5Aep\w|eyJ[\w-]+\.[\w-]+\./i
function safeName(value, pattern) {
  return typeof value === 'string' && pattern.test(value) && !sensitive.test(value)
}

export function safePath(value) {
  return safeName(value, /^[\w./-]{1,512}$/) && value.split('/').every(part => /^[\w-][\w.-]*$/.test(part))
}

function diagnostic(value) {
  if (value?.code === 'TASK_FAILED') {
    fields(value, ['code'])
  } else if (value?.code === 'TESTS_FAILED') {
    fields(value, ['code', 'test'])
    if ('test' in value) check(safeName(value.test, /^[A-Za-z]\w{0,79}\.[A-Za-z]\w{0,79}$/))
  } else {
    fields(value, ['code', 'component', 'location', 'missingSymbol'])
    check(value.code === 'DEPLOY_FAILED')
    if ('missingSymbol' in value) check(safeName(value.missingSymbol, /^[A-Za-z]\w{0,79}$/))
    if ('component' in value) check(safeName(value.component, /^[A-Za-z]\w{0,79}(?:\.[A-Za-z]\w{0,79}){0,3}$/))
    if ('location' in value) {
      fields(value.location, ['path', 'line'])
      check(safePath(value.location.path))
      const { line } = value.location
      check(line === undefined || (Number.isSafeInteger(line) && line > 0 && line <= 10000000))
    }
  }
  return value
}

function project({ step, task, facts }) {
  check(typeof step === 'string' && /^\d{1,6}(?:\/\d{1,6}){0,11}$/.test(step))
  check(Array.isArray(facts) && facts.length > 0 && facts.length <= maxFacts)
  return { step, task: tasks.has(task) ? task : undefined, facts: facts.map(diagnostic) }
}

function snapshot(env) {
  const { RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = env
  check([GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT].every(x => /^[1-9]\d{0,19}$/.test(x)))
  return join(RUNNER_TEMP, 'nimba-source-' + GITHUB_RUN_ID + '-' + GITHUB_RUN_ATTEMPT + '.json')
}

// Validation stops at the first failed task. Its enclosing flows can fail too.
export class Capture {
  started = false
  failure

  event(row, bytes) {
    if (row.event === 'run.start') {
      check(!this.started && row.kind === 'flow' && row.name === sourceFlow)
      this.started = true
    }
    if (row.event === 'step.end' && row.status === 'failed' && row.kind === 'task') {
      check(this.started && !this.failure && bytes <= maxBytes)
      this.failure = project({ step: row.path, task: row.name, facts: row.diagnostic })
    }
  }

  async save() {
    if (this.failure) await writeFile(snapshot(process.env), JSON.stringify(this.failure), { flag: 'wx', mode: 0o600 })
  }
}

export async function loadEvidence(env, tracked) {
  // The checkout or cleanup step could have replaced the temporary file.
  const file = await open(snapshot(env), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    check(stat.isFile() && stat.size <= maxBytes)
    const buffer = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await file.read(buffer)
    check(bytesRead === stat.size)
    const data = JSON.parse(buffer.toString('utf8', 0, bytesRead))
    fields(data, ['step', 'task', 'facts'])
    const { step, task, facts } = project(data)
    const unique = new Map()
    for (const fact of facts) {
      const { code, component, test, location, missingSymbol } = fact
      const path = location && tracked(location.path)
      const entry = { phase: 'execution', step, task, code, component, test, missingSymbol,
        location: path ? { path, line: location.line } : undefined }
      unique.set(JSON.stringify(entry), entry)
    }
    return [...unique.values()]
  } finally {
    await file.close()
  }
}
