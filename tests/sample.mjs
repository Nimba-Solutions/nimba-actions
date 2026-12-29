// Exercise the public action with synthetic CLI events. No Salesforce credentials.
const emit = row => console.log(JSON.stringify(row))
const start = (path, name, kind = 'task') => {
  const step = { path, name, kind, depth: path.split('/').length - 1 }
  emit({ event: 'step.start', ...step })
  return (durationMs, status = 'done', reason) => emit({ event: 'step.end', ...step, status, durationMs, reason })
}
const info = (path, summary, appendSummary = false) =>
  emit({ event: 'message', level: 'info', path, message: 'private-value', summary, appendSummary })

const name = process.argv[4]
emit({ event: 'run.start', name, kind: 'flow', project: 'Example' })
emit({ event: 'org', kind: 'scratch', orgId: 'private-value', username: 'private-value' })
const dependencies = start('1', 'dependencies', 'flow')
const update = start('1/1', 'update_dependencies')
info('1/1', 'No dependencies')
update(113)
const pre = start('1/2', 'deploy_pre')
info('1/2', 'No bundles')
pre(3)
dependencies(123)
const group = start('2', 'deploy_unmanaged', 'flow')
start('2/1', 'unschedule_apex')(273)
const deploy = start('2/2', 'deploy')
for (const progress of [0.53, 0.54]) emit({ event: 'message', path: '2/2', progress, message: 'private-value' })
info('2/2', '::error::private-value')
if (process.env.SAMPLE_FAILURE) {
  const reason = 'ApexClass AccountService:42:7: Variable does not exist: accountId\n::error::private-value'
  deploy(8300, 'failed', reason)
  group(8600, 'failed', reason)
  emit({ event: 'run.end', name, durationMs: 8900, success: false, error: reason, counts: { done: 3, failed: 1 } })
  process.exitCode = 1
} else {
  info('2/2', '45 components')
  info('2/2', '6 updated', true)
  deploy(11000)
  emit({ event: 'step.end', name: 'deploy', path: '2/3', kind: 'task', status: 'skipped', reason: 'Condition was false.' })
  const snapshot = start('2/5', 'snapshot_changes')
  info('2/5', '58 members')
  snapshot(950)
  group(13000)
  const tests = start('3', 'run_tests')
  emit({ event: 'message', level: 'info', path: '3', message: '42 tests passed.' })
  tests(18500)
  emit({ event: 'run.end', name, durationMs: 31623, success: true, counts: { done: 6, skipped: 1 } })
}
