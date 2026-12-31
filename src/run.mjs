import { Report } from './report.mjs'
import { Capture, sourceFlow } from './evidence.mjs'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, readFile } from 'node:fs/promises'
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

async function trustedCheckout(env) {
  if (!env.GITHUB_ACTIONS && !env.GITHUB_EVENT_NAME && !env.GITHUB_RUN_ID && !env.CI) return true
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'workflow_dispatch') return false
  try {
    const { repository } = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'))
    if (!repository?.default_branch || !env.GITHUB_REPOSITORY || repository.full_name !== env.GITHUB_REPOSITORY ||
        env.GITHUB_REF !== 'refs/heads/' + repository.default_branch || !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA)) return false
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return git('rev-parse', 'HEAD') === env.GITHUB_SHA && !git('status', '--porcelain', '--untracked-files=all')
  } catch {
    return false
  }
}

async function healing(env, name, outputs, args) {
  const { NIMBA_HEAL: heal = '', NIMBA_HEAL_MODE: mode = '' } = env
  if (!['', 'true', 'false'].includes(heal)) throw new InputError('Set heal to true or false.')
  if (!['', 'analyze', 'repair'].includes(mode)) throw new InputError('Set heal-mode to analyze or repair.')
  if (heal === 'false' && mode) throw new InputError('Remove heal-mode when disabling recovery.')

  const requested = heal === 'true' || !!mode
  if (/(?:^|[_.:-])(?:package|packaged|unlocked)(?:$|[_.:-])/i.test(name) ||
      env.NIMBA_CAPTURE_FAILURE === 'true' || env.NIMBA_PACKAGE_HUB_ID || outputs.length) {
    if (requested) throw new InputError('Recovery cannot run with package operations or failure capture.')
    return false
  }
  if (!await trustedCheckout(env)) {
    if (requested) throw new InputError('Recovery requires a clean checkout of the manually dispatched default branch or a local run.')
    return false
  }
  if (heal) args.push(heal === 'true' ? '--heal' : '--no-heal')
  if (mode) args.push('--heal-mode', mode)
  return heal !== 'false' && env.NIMBA_AI_MODE !== 'off'
}

async function inputs(env) {
  const { NIMBA_CLI: cli, NIMBA_FLOW: flow, NIMBA_TASK: task, NIMBA_ORG: org, NIMBA_DELETE_ORG: remove = 'false' } = env
  if (!cli || !isAbsolute(cli)) throw new InputError('Run Nimba setup first.')
  if (!!flow === !!task || !/^[\w][\w.:-]*$/.test(flow || task)) throw new InputError('Specify one flow or task name.')
  if (!['true', 'false'].includes(remove) || (task && remove === 'true')) throw new InputError('Only flows support delete-org.')
  const args = [cli, flow ? 'flow' : 'task', 'run', flow || task, '--json', '--no-prompt']
  const outputs = entries(env.NIMBA_OUTPUTS)
  const heal = await healing(env, flow || task, outputs, args)
  if (org?.startsWith('-')) throw new InputError('An org name cannot begin with a dash.')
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
  for (const [alias, field] of outputs) {
    if (!flow || !Object.hasOwn(validators, alias) || typeof field !== 'string' || !/^\d+(?:\/\d+)*\.\w+$/.test(field)) {
      throw new InputError('Select a supported output and a flow step field.')
    }
    args.push('--output', alias + '=' + field)
  }
  return { args, outputs, heal }
}

const summary = []
const report = new Report()
let end
async function run(args, heal) {
  report.start(args[3])
  let capture = process.env.NIMBA_CAPTURE_FAILURE === 'true' && args[1] === 'flow' && args[3] === sourceFlow
    ? new Capture() : undefined
  const env = { ...process.env }
  delete env.NIMBA_HEAL_TRUSTED
  if (heal && !env.NIMBA_HEAL && !env.NIMBA_HEAL_MODE) env.NIMBA_HEAL_TRUSTED = 'true'
  delete env.NIMBA_HEAL
  delete env.NIMBA_HEAL_MODE
  if (!heal) {
    for (const key of Object.keys(env)) {
      if (/^(NIMBA_AI_.*|OPENAI_API_KEY|ANTHROPIC_API_KEY)$/i.test(key)) delete env[key]
    }
    env.NIMBA_AI_MODE = 'off'
  }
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
      if (row.event === 'recovery' && !heal) invalid = true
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
  const { args, outputs, heal } = await inputs(process.env)
  await publish(outputs, await run(args, heal))
} catch (error) {
  report.close()
  console.error('::error::' + (error instanceof InputError ? error.message : 'Nimba failed or returned invalid outputs.'))
  process.exitCode = 1
} finally {
  const markdown = report.finish(!process.exitCode, end, summary)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown)
}
