// Only render a one-token identifier edit. Never quote a source line or arbitrary commit text.
function change(files) {
  if (files?.length !== 1) return
  const { filename, patch } = files[0]
  const file = /^force-app\/main\/default\/classes\/([A-Za-z]\w{0,79}\.cls)$/.exec(filename)?.[1]
  if (!file || !patch) return
  const lines = patch.split('\n')
  const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(lines[0])
  const index = lines.findIndex(line => line.startsWith('-'))
  if (!hunk || index < 1 || !lines[index + 1]?.startsWith('+') ||
      lines.filter(line => /^[-+@]/.test(line)).length !== 3) return
  const before = lines[index].slice(1)
  const after = lines[index + 1].slice(1)
  const target = Number(hunk[1]) + index - 1
  for (const match of before.matchAll(/\b[A-Za-z]\w{0,79}\b/g)) {
    const start = match.index
    const suffix = before.slice(start + match[0].length)
    if (!after.startsWith(before.slice(0, start)) || !after.endsWith(suffix)) continue
    const next = after.slice(start, after.length - suffix.length)
    if (!/^[A-Za-z]\w{0,79}$/.test(next) || next === match[0]) continue
    if ([file, match[0], next].some(name => /^(?:gh[pousr]_|github_pat_|AKIA|00D\w{12})/i.test(name))) return
    return { file, target, from: match[0], to: next }
  }
}

function sourceResult(env) {
  const count = env.APEX_PASSED
  if (!/^[1-9]\d*$/.test(count)) return 'Source validation passed.'
  return 'Deployment and ' + count + ' Apex ' + (count === '1' ? 'test' : 'tests') + ' passed.'
}

function failure(env, description) {
  const cleanup = env.CLEANUP === 'failure' ? ' Check the Dev Hub for an abandoned scratch org.' : ''
  const advice = {
    'Setup failed': ' Check workflow permissions and Dev Hub sign-in.',
    'Fix publication failed': ' Check the PR branch before retrying.',
    'Source validation cancelled': ' Rerun on the latest commit.'
  }
  return description + '.' + (advice[description] ?? '') + cleanup
}

function packageResult(env) {
  if (env.TEST_PACKAGE !== 'true') return ''
  if (env.BUILD === 'success' && env.INSTALL === 'success') return 'Package build, installation and tests passed.'
  const label = value => ({ success: 'passed', failure: 'failed', skipped: 'skipped', cancelled: 'cancelled' })[value] ?? 'incomplete'
  return 'Package build ' + label(env.BUILD) + '. Package installation and tests ' + label(env.INSTALL) + '.'
}

function table(rows) {
  return ['| Step | Summary |', '| --- | --- |', ...rows.map(([title, link, text]) =>
    '| [' + title + '](' + link + ') | ' + text + ' |')].join('\n')
}

export function validationSummary(env, state, description, commit, run, checks) {
  const source = state === 'success' || (description.startsWith('Package ') && env.RESULT === 'success')
    ? sourceResult(env) : failure(env, description)
  const rows = [['Source validation', run, source]]
  const packages = packageResult(env)
  if (packages) rows.push(['Package validation', checks, packages])
  rows[0][2] += ' [' + commit.slice(-40, -33) + '](' + commit + ')'
  return table(rows)
}

export async function fixSummary(env, pr, request, url, head, run, state, description) {
  const commit = url + '/commit/' + head
  const pending = state === 'pending'
  const checks = url + '/pull/' + pr.number + '/checks'
  let errorLink = pending ? run : url + '/pull/' + pr.number + '/commits'
  let error = 'An undefined Apex identifier blocked deployment.'
  let fix = 'Nimba corrected the identifier in ' + head.slice(0, 7) + '.'
  try {
    const record = await request('commits/' + head)
    const marker = /^Fix Apex after source validation\n\nnimba-fix: ([1-9]\d*) \(PR #([1-9]\d*)\)$/.exec(record.commit.message.trim())
    if (record.sha === head && record.author?.login === 'github-actions[bot]' &&
        record.commit.verification?.verified && marker?.[2] === String(pr.number)) {
      if (!pending) errorLink = url + '/actions/runs/' + marker[1]
      const edit = change(record.files)
      if (edit) {
        const parent = record.parents?.[0]?.sha
        const line = '`' + edit.file + ':' + edit.target + '`'
        const location = /^[a-f0-9]{40}$/.test(parent)
          ? '[' + line + '](' + url + '/blob/' + parent + '/' + record.files[0].filename + '#L' + edit.target + ')' : line
        error = 'Undefined identifier `' + edit.from + '` in ' + location + '.'
        fix = 'Replaced `' + edit.from + '` with `' + edit.to + '`.'
      }
    }
  } catch {
    // A missing diff must not hide the validation result.
  }
  const summary = state === 'success' ? [sourceResult(env), packageResult(env)].filter(Boolean).join(' ')
    : pending ? 'Pending. If prompted, a writer must select **Approve workflows**.' +
      (env.CLEANUP === 'failure' ? ' Check the Dev Hub for an abandoned scratch org.' : '')
    : failure(env, description)
  return table([
    ['Original error', errorLink, error],
    ['Automatic fix', commit, fix],
    ['Validation run', pending ? checks : run, summary]
  ])
}
