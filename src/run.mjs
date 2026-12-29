import { Report } from './report.mjs'
import { Capture, sourceFlow } from './evidence.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'

const versionId = value => typeof value === 'string' && /^04t[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(value)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validators = {
  'version-id': versionId,
  'version-number': value => typeof value === 'string' && /^\d+(?:\.\d+){1,3}$/.test(value),
  'package-id': value => typeof value === 'string' && /^0Ho[A-Za-z0-9]{12}(?:[A-Za-z0-9]{3})?$/.test(value),
  dependencies: value => Array.isArray(value) && value.every(item =>
    object(item) && Object.keys(item).length === 1 && versionId(item.version_id)),
}

class InputError extends Error {}

function entries(text) {
  try {
    const values = JSON.parse(text || '{}')
    if (object(values)) return Object.entries(values)
  } catch {}
  throw new InputError('Options and outputs must be JSON objects.')
}

function inputs(env) {
  const { NIMBA_CLI: cli, NIMBA_FLOW: flow, NIMBA_TASK: task, NIMBA_ORG: org, NIMBA_DELETE_ORG: remove = 'false' } = env
  if (!cli || !isAbsolute(cli)) throw new InputError('Run Nimba setup first.')
  if (!!flow === !!task || !/^[\w][\w.:-]*$/.test(flow || task)) throw new InputError('Specify one flow or task name.')
  if (!['true', 'false'].includes(remove) || (task && remove === 'true')) throw new InputError('Only flows support delete-org.')
  const args = [cli, flow ? 'flow' : 'task', 'run', flow || task, '--json', '--no-prompt']
  if (org) args.push('--org', org)
  const hub = env.NIMBA_PACKAGE_HUB_ID
  if (hub) {
    if (!/^00D[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(hub) ||
        !['ci_build_unlocked', 'ci_build_unlocked_feature', 'ci_promote_unlocked'].includes(flow)) {
      throw new InputError('Package approval requires an exact Dev Hub ID and an unlocked CI build or promotion flow.')
    }
    args.push('--package-hub-id', hub)
  }
  if (remove === 'true') args.push('--delete-org')
  for (const [key, value] of entries(env.NIMBA_OPTIONS)) {
    if (!(flow ? /^[\w:/-]+\.[\w-]+$/ : /^[\w-]+$/).test(key)) throw new InputError('Invalid option name.')
    args.push('-o', key + '=' + (typeof value === 'string' ? value : JSON.stringify(value)))
  }
  const outputs = entries(env.NIMBA_OUTPUTS)
  for (const [alias, field] of outputs) {
    if (!flow || !Object.hasOwn(validators, alias) || typeof field !== 'string' || !/^\d+(?:\/\d+)*\.\w+$/.test(field)) {
      throw new InputError('Select a supported output and a flow step field.')
    }
    args.push('--output', alias + '=' + field)
  }
  return { args, outputs }
}

const summary = []
const report = new Report()
let end
async function run(args) {
  report.start(args[3])
  let capture = process.env.NIMBA_CAPTURE_FAILURE === 'true' && args[1] === 'flow' && args[3] === sourceFlow
    ? new Capture() : undefined
  const env = { ...process.env }
  for (const key of ['GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_STEP_SUMMARY', 'NIMBA_OPTIONS', 'NIMBA_OUTPUTS']) delete env[key]
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let invalid = false
  // Drain the stream even on invalid output so the CLI can finish scratch org cleanup.
  lines.on('line', line => {
    if (!line.trim()) return
    let row
    try {
      row = JSON.parse(line)
      if (end || typeof row?.event !== 'string') invalid = true
      if (!end) report.event(row)
      if (row.event === 'run.end') end = row
    } catch {
      invalid = true
    }
    if (!capture || invalid) return
    try {
      capture.event(row, Buffer.byteLength(line))
    } catch {
      // Discard the entire snapshot without changing the workflow result.
      capture = undefined
    }
  })
  const [code] = await once(child, 'close')
  if (capture && !invalid && code && end?.success === false && end.name === sourceFlow) await capture.save()
  if (code !== 0 || invalid || end?.success !== true) throw new Error()
  return end.outputs === undefined ? {} : end.outputs
}

async function publish(requested, values) {
  if (!object(values) || Object.keys(values).length !== requested.length) throw new Error()
  const lines = requested.map(([name]) => {
    const value = values[name]
    if (!Object.hasOwn(values, name) || !validators[name](value)) throw new Error()
    return name + '=' + (typeof value === 'string' ? value : JSON.stringify(value)) + '\n'
  })
  if (lines.length) await appendFile(process.env.GITHUB_OUTPUT, lines.join(''))
  if (values['version-id']) {
    const version = values['version-number'] ? ' ' + values['version-number'] : ''
    summary.push('📦 **Package version' + version + '** &nbsp; `' + values['version-id'] + '`')
  }
}

try {
  const { args, outputs } = inputs(process.env)
  await publish(outputs, await run(args))
} catch (error) {
  report.close()
  console.error('::error::' + (error instanceof InputError ? error.message : 'Nimba failed or returned invalid outputs.'))
  process.exitCode = 1
} finally {
  const markdown = report.finish(!process.exitCode, end, summary)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown)
}
