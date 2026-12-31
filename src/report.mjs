import { stripVTControlCharacters } from 'node:util'

const tones = { done: 32, skipped: 90, failed: 31, ignored: 33, active: 36, title: 1 }
const icons = { done: '✓', skipped: '–', failed: '×', ignored: '!', active: '◉' }
const paint = (tone, text) => process.env.GITHUB_ACTIONS === 'true' && !process.env.NO_COLOR
  ? `\x1b[${tones[tone]}m${text}\x1b[0m` : text
const muted = text => paint('skipped', text)
const rule = '─'.repeat(84)
const label = (name, fallback) => typeof name === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,80}$/.test(name) ? name : fallback
const pathOf = row => typeof row.path === 'string' && /^\d+(?:\/\d+){0,30}$/.test(row.path) ? row.path : ''
const length = text => stripVTControlCharacters(text).length
const space = n => ' '.repeat(Math.max(2, n))

function duration(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0) return ''
  if (ms < 1000) return ms + 'ms'
  const seconds = Math.round(ms / 1000)
  if (ms < 10000) return (ms / 1000).toFixed(1) + 's'
  return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's'
}

function line(left, result = '', time = '') {
  const body = result ? left + space(36 - length(left)) + muted(result) : left
  console.log(time ? body + space(84 - length(body) - time.length) + muted(time) : body)
}

// Public logs only receive known summaries and structured portions of errors.
function detail(row) {
  const value = row.summary
  if (value === 'No changes' || typeof value === 'string' && /^\d+ components? · \d+ bundles$/.test(value)) return value
  if (typeof value === 'string' && value.length <= 90 && /^(?:No (?:dependencies|bundles|dataset|snapshot)|Admin updated|\d+ (?:members?|components?|dependencies|dependency|skipped)|\d+ (?:created|updated|deleted)(?: · \d+ (?:created|updated|deleted)){0,2})$/.test(value)) return value
  const tests = /^(\d+) tests? passed\.$/.exec(row.message)
  if (tests) return tests[1] + (tests[1] === '1' ? ' test passed' : ' tests passed')
  if (row.message === 'Coverage was not checked, because the org has the managed package.') return 'Coverage skipped'
  return ''
}

function diagnosis(text) {
  if (typeof text !== 'string') return ''
  const notes = new Set()
  for (const part of text.split('\n', 30)) {
    const coverage = /^The org has (\d+)% coverage and needs (\d+)%\.$/.exec(part)
    const tests = /^(\d+) of (\d+) tests failed\.$/.exec(part)
    const component = /^(ApexClass|ApexTrigger|LightningComponentBundle) ([\w.]{1,90}:\d+(?::\d+)?): /.exec(part)
    const method = /^(\w{1,80}\.\w{1,80}): /.exec(part)
    if (coverage) notes.add(coverage[1] + '% coverage · ' + coverage[2] + '% required')
    if (tests) notes.add(tests[1] + ' of ' + tests[2] + ' tests failed')
    if (component) notes.add(component[1] + ' ' + component[2] + (/Variable does not exist: \w+\.?$/.test(part) ? ' · Undefined variable' : ''))
    if (method && /^\d+ of \d+ tests failed\./.test(text)) notes.add(method[1])
  }
  return [...notes].join(' · ')
}

const phases = new Map([
  ['diagnosing', 'Diagnosing failure'],
  ['diagnosed', 'Diagnosis complete'],
  ['verifying', 'Verifying correction'],
  ['applied', 'Applied correction to the working tree'],
  ['retrying', 'Retrying task'],
  ['stopped', 'Recovery stopped'],
])

// Recovery summaries may contain model output. Only display fixed explanations.
const stopped = new Map([
  ['The proposed edit did not match the checked-out Apex source or the reported identifier.',
    'The proposed edit did not match the source or the reported identifier. Check the name on the failing line.'],
  ['The model declined to propose a fix.', 'The model declined to propose a fix. Review the failing line and correct it manually.'],
  ['The cited locations must identify an eligible Apex implementation.',
    'The cited locations did not identify an eligible Apex class. Review the compiler errors in the implementation.'],
  ['No missing Apex identifier to fix.', 'Automatic fixes require a missing Apex identifier. Review the deployment error.'],
  ['Diagnosis only. No verified automatic fix is available for this task.', 'This task only supports diagnosis in this run. Review the failure and correct it manually.'],
  ['No fix passed verification.', 'No fix passed verification. Review the failing code and submit a correction.'],
  ['The patch failed the secret check.', 'The proposed fix failed the secret check. Review the source for exposed credentials.'],
  ['Could not apply the verified Apex repair. Check the current revision and local changes.', 'The patch could not be applied. Check the revision and local changes.'],
  ['Recovery cancelled.', 'Recovery was cancelled. Rerun validation when ready.'],
  ['Recovery could not finish. Check model access, the project settings and the checkout.', 'Check model access, the project settings and the checkout.'],
])

const titles = new Map([
  ['ci_validate_source', 'Source validation'],
  ['ci_test_package', 'Package validation'],
  ['ci_build_unlocked', 'Beta package build'],
  ['ci_build_unlocked_feature', 'Feature package build'],
  ['ci_promote_unlocked', 'Promotion to stable'],
  ['dependencies', 'Dependencies'],
  ['update_dependencies', 'Update dependencies'],
  ['deploy_unmanaged', 'Source deployment'],
  ['deploy_pre', 'Deploy pre-install bundles'],
  ['deploy_post', 'Deploy post-install bundles'],
  ['deploy', 'Deploy metadata'],
  ['unschedule_apex', 'Stop scheduled Apex jobs'],
  ['uninstall_packaged_incremental', 'Remove obsolete components'],
  ['snapshot_changes', 'Record metadata changes'],
  ['config_apextest', 'Apex test setup'],
  ['update_admin_profile', 'Update admin profile'],
  ['run_tests', 'Run Apex tests'],
  ['create_package_version', 'Create package version'],
  ['install_managed', 'Install package'],
  ['promote_package_version', 'Promote package version'],
])

function display(name) {
  return titles.get(name) ?? (name[0].toUpperCase() + name.slice(1).replaceAll('_', ' '))
}

function apexCount({ status, name, result }) {
  return status === 'done' && name === 'run_tests' ? /^(\d+) tests? passed$/.exec(result)?.[1] : undefined
}

function highlights(rows) {
  const results = []
  for (const row of rows) {
    const { status, name, result } = row
    if (status !== 'done') continue
    const tests = apexCount(row)
    if (tests) {
      results.unshift(`🧪 **${tests}** Apex ${tests === '1' ? 'test' : 'tests'} passed`)
    }
    const [components, ...changes] = result.split(' · ')
    if (name === 'deploy' && /^\d+ components?$/.test(components)) {
      const deployed = changes.some(change => /^\d+ (created|updated|deleted)$/.test(change))
      const count = components.replace(/^\d+/, '**$&**')
      const breakdown = changes.length ? ' &nbsp; <sub>' + changes.join(' · ') + '</sub>' : ''
      results.push(`📦 ${count}${deployed ? ' deployed' : ''}${breakdown}`)
    }
  }
  return results.join(' &nbsp; · &nbsp; ')
}

function taskDetails(rows, counts, open) {
  if (!rows.length) return []
  const caption = '<strong>Task details</strong>' + (counts ? ' &nbsp; <sub>' + counts + '</sub>' : '')
  const lines = [open ? '<details open>' : '<details>', `<summary>${caption}</summary>`, '', '~~~text']
  const entries = rows.map(({ path, name, status, time, result, depth, flow }) => {
    const prefix = depth ? '   '.repeat(depth) : path ? path.padStart(2, '0') + '  ' : ''
    const icon = flow && status === 'done' ? '' : (icons[status] ?? '○') + ' '
    const title = prefix + icon + display(name)
    // Keep the full change breakdown in the headline.
    let note = status ? result : 'Interrupted'
    if (name === 'deploy' && status === 'done' && /^\d+ components? · /.test(note)) {
      note = note.split(' · ')[0]
    }
    return { title, note, time, depth }
  })
  const column = Math.min(38, entries.reduce((width, row) => Math.max(width, row.title.length + 3), 0))
  for (const [index, { title, note, time, depth }] of entries.entries()) {
    if (index && !depth) lines.push('')
    const split = note && (title.length >= column || column + note.length > 61)
    const body = note && !split ? title.padEnd(column) + note : title
    lines.push(time ? body + space(70 - body.length - time.length) + time : body)
    if (split) lines.push(' '.repeat(depth * 3 + 2) + note)
  }
  return [...lines, '~~~', '', '</details>', '']
}

export class Report {
  rows = new Map()
  recovery = new Map()
  annotated = false
  group = ''
  title = 'Nimba'
  errors = new Set()
  pending = new Map()
  fix
  publicationFailed = false

  get apexPassed() {
    return [...this.rows.values()].map(apexCount).findLast(Boolean) ?? ''
  }

  fixed({ repo, head, number }, url) {
    this.close()
    const original = 'https://github.com/' + repo + '/commit/' + head
    const sha = /\/commit\/([0-9a-f]{40})$/.exec(url)[1]
    this.fix = { number, original, head, url, sha }
    console.log('::warning::Fixed automatically. Validation failed on ' + original +
      ' and passed after the fix. Review the Apex changes at ' + url + ' and wait for fresh validation. GitHub may require approval from a repository writer.')
  }

  start(name) {
    this.title = display(label(name, 'Nimba'))
    const project = process.env.GITHUB_REPOSITORY?.split('/')[1]
    const repo = project && /^[\w.-]+$/.test(project) ? '  ' + muted(project) : ''
    line(paint('active', '◆ ' + this.title) + repo, '', new Date().toISOString().slice(11, 19) + ' UTC')
    console.log(muted(rule))
  }

  close() {
    if (this.group) console.log('::endgroup::')
    this.group = ''
  }

  event(row) {
    if (row.event === 'org' && ['scratch', 'persistent'].includes(row.kind)) {
      console.log(muted('  ' + row.kind + ' org'))
      return
    }
    const path = pathOf(row)
    const current = this.rows.get(path)
    if (row.event === 'recovery') {
      const phase = phases.get(row.phase)
      if (!phase || !Number.isSafeInteger(row.attempt) || row.attempt < 1) return
      clearTimeout(this.pending.get(path))
      const title = 'Recovery' + (path ? ' · Step ' + path : '') + ' · Attempt ' + row.attempt
      line('  ' + paint(row.phase === 'stopped' ? 'ignored' : 'active', title), phase)
      if (row.phase === 'stopped') {
        const reason = stopped.get(row.summary) ?? 'Review the failed step and correct the source or configuration manually.'
        console.log('    ' + reason)
        this.recovery.set(title, 'Recovery stopped. ' + reason)
      } else if (row.phase === 'applied') this.recovery.set(title, phase)
      return
    }
    if (row.event === 'message') {
      if (!current || current.status) return
      const result = detail(row)
      if (result) current.result = (row.appendSummary && current.result ? current.result + ' · ' + result : result).slice(0, 120)
      if (Number.isFinite(row.progress) && row.progress >= 0 && row.progress <= 1) {
        const percent = Math.round(row.progress * 100)
        if (percent >= current.next && percent < 100) {
          clearTimeout(this.pending.get(path))
          const bars = Math.round(percent / 5)
          line('      ' + paint('active', display(current.name)), '━'.repeat(bars) + '─'.repeat(20 - bars), percent + '%')
          current.next = percent + 20
        }
      }
      return
    }
    if (!['step.start', 'step.end'].includes(row.event)) return
    const flow = row.kind === 'flow'
    const name = label(row.name, flow ? 'Flow' : 'Task')
    const heading = display(name)
    const depth = path ? path.split('/').length - 1 : 0
    const prefix = depth ? '   '.repeat(depth) : path ? muted(path.padStart(2, '0')) + '  ' : ''
    const entry = { path, name, flow, depth, result: '', next: 1 }
    if (row.event === 'step.start') {
      this.rows.set(path, entry)
      clearTimeout(this.pending.get(path))
      if (!flow) {
        const timer = setTimeout(() => line(prefix + paint('active', '◉ ' + heading), 'Running'), 5000)
        this.pending.set(path, timer.unref())
      }
      if (flow && !depth && path) {
        this.close()
        this.group = path
        console.log('::group::' + path.padStart(2, '0') + '  ' + heading)
      } else if (flow) line(prefix + paint('title', heading))
      return
    }
    const status = row.status
    clearTimeout(this.pending.get(path))
    this.pending.delete(path)
    if (!Object.hasOwn(icons, status) || status === 'active') return
    const item = current ?? entry
    this.rows.set(path, item)
    item.status = status
    item.time = status === 'skipped' ? '' : duration(row.durationMs)
    if (status === 'skipped') item.result = String(row.reason).startsWith('Condition') ? 'Condition not met' : 'Skipped'
    if (status === 'failed' || status === 'ignored') {
      item.result = diagnosis(row.reason) || (status === 'ignored' ? 'Ignored failure' : 'Failed')
      if (flow && [...this.rows.values()].some(child =>
        child.path.startsWith(path + '/') && child.status === status && child.result === item.result)) item.result = ''
      if (!flow || !this.errors.size) this.errors.add(heading + ' · ' + item.result)
    }
    if (this.group === path) this.close()
    const title = flow ? paint('title', heading) : status === 'skipped' ? muted(heading) : heading
    line(prefix + paint(status, icons[status]) + ' ' + title, status === 'failed' && !flow ? '' : item.result, item.time)
    if (status === 'failed' && !flow) {
      this.annotated = true
      console.log('::error::' + heading + ' · ' + item.result)
    }
  }

  finish(success, end, extra = []) {
    for (const timer of this.pending.values()) clearTimeout(timer)
    this.close()
    const counts = ['done', 'skipped', 'failed', 'ignored'].flatMap(key => {
      const n = end?.counts?.[key]
      return Number.isSafeInteger(n) && n > 0 ? [n + ' ' + key] : []
    }).join(' · ')
    const verb = !success ? 'failed' : this.title.endsWith('validation') ? 'passed' : 'completed'
    const title = this.fix ? 'Fixed automatically · PR #' + this.fix.number : this.publicationFailed ? 'Fix publication failed'
      : this.title + ' ' + verb
    const time = duration(end?.durationMs)
    console.log(muted(rule))
    const tone = !success ? 'failed' : this.fix || this.errors.size ? 'ignored' : 'done'
    line(paint(tone, icons[tone] + ' ' + title), counts, time)
    const rows = [...this.rows.values()]
    const heading = (!success ? '❌' : tone === 'ignored' ? '⚠️' : '✅') + ' ' + title
    const markdown = ['### ' + heading + (time ? ' in ' + time : ''), '']
    if (this.fix) {
      const { original, head, url, sha } = this.fix
      markdown.push(`[Original commit \`${head.slice(0, 7)}\`](${original}) failed validation. The retry passed with [fix \`${sha.slice(0, 7)}\`](${url}).`, '',
        'Review the Apex changes and wait for a fresh validation run on the new commit. GitHub may require approval from a repository writer.', '')
    } else if (this.publicationFailed) {
      markdown.push('Validation passed in the runner’s working tree. Check the PR branch before rerunning the workflow.', '')
    }
    if (!success && !this.errors.size) this.errors.add(diagnosis(end?.error) || 'Nimba could not complete the run. Check the failed step in the job log.')
    if (this.errors.size) {
      markdown.push(success ? '> **Ignored failures**' : '> **Failure details**')
      for (const error of this.errors) markdown.push('>', '> ' + error)
      markdown.push('')
    }
    const results = highlights(rows)
    if (results) markdown.push(results, '')
    if (!this.fix) {
      for (const [attempt, note] of this.recovery) markdown.push('**' + attempt + '** · ' + note, '')
    }
    if (extra.length) markdown.push(...extra, '')
    return [...markdown, ...taskDetails(rows, counts, !success || this.errors.size > 0)].join('\n')
  }
}
