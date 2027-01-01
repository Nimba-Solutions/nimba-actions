import { Report } from './report.mjs'
import { serveTurns } from './fix-turns.mjs'
import { Capture, sourceFlow } from './evidence.mjs'
import { authorizeFixes, selectModel, publishFix, FixError } from './publish-fix.mjs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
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

async function allowFixes(env, name, outputs, args, token) {
  const fix = env.NIMBA_FIX ?? ''
  if (!['', 'true', 'false'].includes(fix)) throw new InputError('Set fix to true or false.')
  const requested = fix === 'true'
  if (/(?:^|[_.:-])(?:package|packaged|unlocked)(?:$|[_.:-])/i.test(name) ||
      env.NIMBA_CAPTURE_FAILURE === 'true' || env.NIMBA_PACKAGE_HUB_ID || outputs.length) {
    if (requested) throw new InputError('Recovery cannot run with package operations or failure capture.')
    return false
  }
  if (env.NIMBA_INLINE_PR === 'true') {
    if (fix === 'false' || env.NIMBA_AI_MODE === 'off') return false
    if (env.NIMBA_FLOW !== sourceFlow || env.NIMBA_ORG !== 'feature' || entries(env.NIMBA_OPTIONS).length ||
        env.NIMBA_DELETE_ORG === 'true' || requested) {
      throw new InputError('Inline PR fixes require the standard feature source flow and project settings.')
    }
    return authorizeFixes(token)
  }
  if (env.GITHUB_ACTIONS || env.GITHUB_EVENT_NAME || env.GITHUB_RUN_ID || env.CI) {
    if (requested) throw new InputError('Automatic fixes require an authorized feature PR or a local run.')
    return false
  }
  if (fix) args.push(requested ? '--fix' : '--no-fix')
  return fix !== 'false' && env.NIMBA_AI_MODE !== 'off'
}

async function inputs(env, token) {
  const { NIMBA_CLI: cli, NIMBA_FLOW: flow, NIMBA_TASK: task, NIMBA_ORG: org, NIMBA_DELETE_ORG: remove = 'false' } = env
  if (!cli || !isAbsolute(cli)) throw new InputError('Run Nimba setup first.')
  if (!!flow === !!task || !/^[\w][\w.:-]*$/.test(flow || task)) throw new InputError('Specify one flow or task name.')
  if (!['true', 'false'].includes(remove) || (task && remove === 'true')) throw new InputError('Only flows support delete-org.')
  const args = [cli, flow ? 'flow' : 'task', 'run', flow || task, '--json', '--no-prompt']
  const outputs = entries(env.NIMBA_OUTPUTS)
  const fix = await allowFixes(env, flow || task, outputs, args, token)
  // The validation summary comes from events. Reports would dirty the exact source tree being verified.
  if (object(fix)) args.push('-o', 'run_tests.junit_output=', '-o', 'run_tests.json_output=')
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
  return { args, outputs, fix }
}

const summary = []
const report = new Report()
let end
async function run(args, fix, checkpointKey) {
  report.start(args[3])
  let capture = process.env.NIMBA_CAPTURE_FAILURE === 'true' && args[1] === 'flow' && args[3] === sourceFlow
    ? new Capture() : undefined
  const env = { ...process.env }
  for (const key of ['ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RESULTS_URL', 'ACTIONS_CACHE_URL']) delete env[key]
  const inline = object(fix)
  const applied = []
  delete env.NIMBA_FIX_TRUSTED
  if (fix && !env.NIMBA_FIX) env.NIMBA_FIX_TRUSTED = 'true'
  delete env.NIMBA_FIX
  delete env.NIMBA_INLINE_PR
  if (!fix || inline) {
    for (const key of Object.keys(env)) {
      if (/^(NIMBA_AI_.*|OPENAI_API_KEY|ANTHROPIC_API_KEY)$/i.test(key)) delete env[key]
    }
    if (!fix) env.NIMBA_AI_MODE = 'off'
  }
  for (const key of ['GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_STEP_SUMMARY', 'NIMBA_OPTIONS', 'NIMBA_OUTPUTS']) delete env[key]
  delete env.NIMBA_INLINE_SETTINGS
  delete env.NIMBA_TURN_SOCKET
  const durable = inline && !!checkpointKey
  if (durable) env.NIMBA_TURN_SOCKET = '3'
  if (inline) env.NIMBA_INLINE_SETTINGS = JSON.stringify(fix.settings)
  const command = inline ? [process.platform === 'win32' ? 'python' : '/usr/bin/python3',
    '-B', join(import.meta.dirname, 'inline_model.py'), process.execPath, ...args] : [process.execPath, ...args]
  const stdio = ['ignore', 'pipe', 'ignore']
  if (durable) stdio.push('pipe')
  const child = spawn(command[0], command.slice(1), { env, windowsHide: true, stdio })
  const turns = durable && serveTurns(child.stdio[3], fix, checkpointKey).then(() => true, () => false)
  // The CLI owns the foreground RPC. Interrupt it and wait for cleanup before the action exits.
  let cancelled = false
  function cancel() {
    if (!cancelled) child.kill('SIGINT')
    cancelled = true
  }
  process.on('SIGINT', cancel)
  process.on('SIGTERM', cancel)
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let started = false
  let invalid = false
  // Drain the stream even on invalid output so the CLI can finish scratch org cleanup.
  lines.on('line', line => {
    if (!line.trim()) return
    let row
    try {
      row = JSON.parse(line)
      if (end || typeof row?.event !== 'string') invalid = true
      if (row.event === 'run.start') {
        if (started || row.kind !== args[1] || row.name !== args[3]) invalid = true
        started = true
      }
      if (!started || (row.event === 'run.end' && row.name !== args[3])) invalid = true
      if (invalid) return
      if (row.event === 'recovery' && !fix) invalid = true
      if (inline && row.event === 'recovery' && row.phase === 'applied') applied.push(row)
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
  const [code] = await once(child, 'close').finally(() => {
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  })
  if (cancelled) throw new InputError('Run cancelled. Check Salesforce for work already submitted before retrying.')
  if (turns && !await turns) throw new InputError('Could not save or restore the automatic fix. Check the checkpoint key and Actions artifact access.')
  if (invalid || !end) throw new InputError('Nimba returned no verifiable result. Check Salesforce for pending work before retrying.')
  if (capture && code && end.success === false) await capture.save()
  if (code !== 0 || end.success !== true) throw new Error()
  return { values: end.outputs === undefined ? {} : end.outputs, applied }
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
  const checkpointKey = process.env.NIMBA_FIX_CHECKPOINT_KEY
  delete process.env.NIMBA_FIX_CHECKPOINT_KEY
  const instructions = process.env['INPUT_FIX-COMMIT-INSTRUCTIONS'] ?? ''
  delete process.env['INPUT_FIX-COMMIT-INSTRUCTIONS']
  const token = process.env['INPUT_FIX-TOKEN']
  for (const [key, value] of Object.entries(process.env)) {
    if (['INPUT_FIX-TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN'].includes(key) || (token && value === token)) delete process.env[key]
  }
  const { args, outputs, fix } = await inputs(process.env, token)
  if (object(fix)) fix.settings = selectModel(fix, process.env)
  const { values, applied } = await run(args, fix, checkpointKey)
  await publish(outputs, values)
  if (object(fix)) {
    const url = await publishFix(fix, applied, instructions)
    if (url) report.fixed(fix, url)
  }
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_EVENT_NAME === 'pull_request' &&
      args[1] === 'flow' && args[3] === sourceFlow) {
    await appendFile(process.env.GITHUB_OUTPUT, 'fixed-sha=' + (report.fix?.sha ?? '') + '\napex-passed=' + report.apexPassed + '\n')
  }
} catch (error) {
  report.close()
  if (error instanceof InputError) report.errors.add(error.message)
  if (error instanceof FixError) {
    report.publicationFailed = end?.success === true
    if (report.publicationFailed && process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, 'publication-failed=true\n')
    }
    report.errors.add(error.message)
  }
  if (error instanceof InputError || error instanceof FixError) console.error('::error::' + error.message)
  else if (!report.annotated || end?.success !== false) console.error('::error::Nimba failed or returned invalid outputs.')
  process.exitCode = 1
} finally {
  const markdown = report.finish(!process.exitCode, end, summary)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown)
}
