import { spawnSync } from 'node:child_process'
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadEvidence, maxBytes, maxFacts, safePath, sourceFlow } from './evidence.mjs'

// Salesforce can omit the package directory. Match only regular files in the tested commit.
export function resolveTracked(paths, path) {
  if (paths.includes(path)) return path
  const matches = paths.filter(candidate => candidate.endsWith('/' + path))
  if (matches.length === 1) return matches[0]
}

function trackedFiles(sha) {
  const result = spawnSync('git', ['--no-replace-objects', 'ls-tree', '-rz', '--full-tree', sha], {
    encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 10000,
  })
  if (result.status !== 0) return []
  return result.stdout.split('\0').filter(row => /^100(?:644|755) blob [a-f0-9]{40}\t/.test(row))
    .map(row => row.slice(row.indexOf('\t') + 1)).filter(safePath)
}

export async function finalize(env) {
  const { GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: id, GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_SHA: revision, NIMBA_HEAD_SHA: head, NIMBA_BASE_SHA: base,
    NIMBA_PREPARE: prepare, NIMBA_SCRATCH: scratch, NIMBA_EXECUTE: execute, NIMBA_CLEANUP: deletion } = env
  const tested = env.NIMBA_TESTED_SHA || revision
  if (![prepare, scratch, execute, deletion].includes('failure')) return
  if (!/^[\w-]{1,39}\/[\w.-]{1,100}$/.test(repository) || !/^[1-9]\d{0,19}$/.test(id) ||
      !/^[1-9]\d{0,8}$/.test(attempt) || ![base, head, tested].every(sha => /^[a-f0-9]{40}$/.test(sha))) {
    throw new Error('Invalid GitHub run metadata.')
  }

  let outcome = 'failed'
  let evidence = []
  if (prepare === 'failure') {
    evidence.push({ phase: 'setup', code: 'PREPARE_FAILED' })
  } else if (scratch === 'failure') {
    evidence.push({ phase: 'setup', code: 'SCRATCH_CREATE_FAILED' })
  } else if (prepare === 'success' && scratch === 'success' && execute === 'failure') {
    let paths
    try {
      evidence = await loadEvidence(env, path => resolveTracked(paths ??= trackedFiles(tested), path))
    } catch {
      outcome = 'incomplete'
    }
  } else if (execute !== 'success') {
    outcome = 'incomplete'
  }

  const cleanup = deletion === 'success' ? 'passed' : deletion === 'failure' ? 'failed'
    : scratch === 'skipped' ? 'unneeded' : 'unknown'
  if (cleanup === 'failed' && evidence.length < maxFacts) {
    evidence.push({ phase: 'cleanup', code: 'SCRATCH_DELETE_FAILED' })
  }
  return { version: 1, run: { repository, id, attempt: Number(attempt), job: 'source' },
    revision: { base, head, tested }, flow: sourceFlow, outcome, cleanup,
    evidence: evidence.map((fact, i) => ({ id: 'E' + (i + 1), ...fact })) }
}

async function publish(env) {
  const report = await finalize(env)
  if (!report) return
  const json = JSON.stringify(report)
  if (Buffer.byteLength(json) > maxBytes) throw new Error('Source failure report exceeds 64 KiB.')
  const path = join(await mkdtemp(join(env.RUNNER_TEMP, 'nimba-failure-')), 'failure.json')
  await writeFile(path, json, { flag: 'wx', mode: 0o600 })
  await appendFile(env.GITHUB_OUTPUT, 'path=' + path + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await publish(process.env)
  } catch {
    console.error('::error::Could not save the source validation failure.')
    process.exitCode = 1
  }
}
