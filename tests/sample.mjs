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
update(9)
const pre = start('1/2', 'deploy_pre')
info('1/2', 'No bundles')
pre(1)
dependencies(12)
const group = start('2', 'deploy_unmanaged', 'flow')
start('2/1', 'unschedule_apex')(195)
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
  info('2/2', '44 created · 1 updated', true)
  deploy(21000)
  emit({ event: 'step.end', name: 'deploy', path: '2/3', kind: 'task', status: 'skipped', reason: 'Condition was false.' })
  emit({ event: 'step.end', name: 'uninstall_packaged_incremental', path: '2/4', kind: 'task', status: 'skipped', reason: 'Condition was false.' })
  const snapshot = start('2/5', 'snapshot_changes')
  info('2/5', '53 members')
  snapshot(533)
  group(22000)
  const config = start('3', 'config_apextest', 'flow')
  const post = start('3/1', 'deploy_post')
  info('3/1', 'No bundles')
  post(0)
  const admin = start('3/2', 'update_admin_profile')
  info('3/2', 'Admin updated')
  admin(8000)
  config(8000)
  const tests = start('4', 'run_tests')
  emit({ event: 'message', level: 'info', path: '4', message: '147 tests passed.' })
  tests(14000)
  emit({ event: 'run.end', name, durationMs: 59000, success: true, counts: { done: 8, skipped: 2 } })
}
