const context = 'Nimba / Validated revision'
const marker = '<!-- nimba:source-validation -->'
const sha = /^[a-f0-9]{40}$/

function result(env, fixed, verifiedBot, commit) {
  const cleanup = env.CLEANUP === 'failure'
    ? 'A maintainer should check the Dev Hub for an abandoned scratch org.' : ''
  const review = 'Review the [automatic fix](' + commit + ').'
  if (fixed) return [
    'pending', 'Automatic fix committed · waiting for fresh validation',
    'The original source failed validation. The retry passed with the fix.',
    review + ' If GitHub shows **Approve workflows**, a repository writer must approve the run. Wait for the new commit to pass validation.', cleanup
  ]
  if (env.RESULT === 'cancelled') return [
    'error', 'Source validation cancelled', 'A maintainer should rerun validation on the latest commit.', cleanup
  ]
  if (env.PREPARE !== 'success') return [
    'failure', 'Setup failed', 'A maintainer should check PR access, required approvals and Dev Hub sign-in in the setup log.'
  ]
  if (env.SCRATCH !== 'success') return [
    'failure', 'Scratch org creation failed', 'A maintainer should check the scratch definition and Dev Hub limits before rerunning.', cleanup
  ]
  if (env.PUBLICATION_FAILED === 'true') return [
    'failure', 'Fix publication failed',
    'The retry passed locally on the runner. The PR author should check the branch and run summary before retrying.', cleanup
  ]
  if (env.EXECUTE !== 'success') return [
    'failure', 'Source validation failed',
    'The PR author should open the run summary, correct deployment or test failures and push an update.', cleanup
  ]
  if (cleanup) return ['failure', 'Scratch org cleanup failed', cleanup, 'Rerun validation after cleanup.']
  if (env.RESULT !== 'success' || env.CLEANUP !== 'success') return [
    'error', 'Source validation incomplete', 'A maintainer should check the run and retry validation.'
  ]
  if (env.TEST_PACKAGE === 'true') {
    for (const [outcome, stage] of [[env.BUILD, 'Package build'], [env.INSTALL, 'Package installation and tests']]) {
      if (outcome === 'success') continue
      const reason = outcome === 'failure' ? 'failed' : outcome === 'cancelled' ? 'cancelled' : 'incomplete'
      return [
        outcome === 'failure' ? 'failure' : 'error', stage + ' ' + reason,
        'Open the validation run to check the package job. Resolve the issue and rerun validation.'
      ]
    }
  } else if (env.TEST_PACKAGE !== 'false' || env.BUILD !== 'skipped' || env.INSTALL !== 'skipped') {
    return ['error', 'Package validation incomplete', 'Check the package configuration and rerun validation.']
  }
  return verifiedBot
    ? ['success', 'Nimba automatically fixed a validation failure', 'The corrected commit passed a fresh validation run.']
    : ['success', 'Feature validation passed']
}

async function updateComment(request, number, body, current) {
  const path = 'issues/' + number + '/comments'
  let previous
  for (let page = 1; ; page++) {
    const comments = await request(path + '?per_page=100&page=' + page)
    previous = comments.find(c => c.user?.login === 'github-actions[bot]' && c.body?.startsWith(marker))
    if (previous || comments.length < 100) break
  }
  if (previous?.body === body || !(await current())) return
  if (previous) await request('issues/comments/' + previous.id, 'PATCH', { body })
  else await request(path, 'POST', { body })
}

export async function reportValidation(env, event, request) {
  const pr = event.pull_request
  const repo = env.GITHUB_REPOSITORY
  if (env.GITHUB_EVENT_NAME !== 'pull_request' || pr?.head.repo?.full_name !== repo) return
  const fixed = env.FIXED_SHA
  const head = fixed || pr.head.sha
  if (!sha.test(head) || !sha.test(pr.head.sha) || !sha.test(pr.base.sha) ||
      !Number.isSafeInteger(pr.number) || fixed === pr.head.sha) throw new Error('Invalid revision')
  const current = async () => {
    const live = await request('pulls/' + pr.number)
    return live.state === 'open' && live.head.repo?.full_name === repo && live.head.sha === head &&
      live.base.ref === pr.base.ref && live.base.sha === pr.base.sha
  }
  if (!(await current())) {
    console.log('::notice::The PR closed or its head or base changed. This run cannot validate the current revision.')
    return
  }

  if (!fixed && env.RESULT === 'success') {
    if (!sha.test(env.GITHUB_SHA)) throw new Error('Missing test merge revision')
    const { parents } = await request('commits/' + env.GITHUB_SHA)
    if (parents.length !== 2 || parents[0].sha !== pr.base.sha || parents[1].sha !== head) {
      throw new Error('Unexpected test merge revision')
    }
  }
  const url = env.GITHUB_SERVER_URL + '/' + repo
  const run = url + '/actions/runs/' + env.GITHUB_RUN_ID + '/attempts/' + env.GITHUB_RUN_ATTEMPT
  const commit = url + '/commit/' + head
  // The writer guard verifies the signed commit and its parent run before setup.
  const bot = env.WRITER_PRS === 'true' && event.sender?.login === 'github-actions[bot]' &&
    event.action === 'synchronize' && env.PREPARE === 'success'
  const [state, description, ...notes] = result(env, fixed, bot, commit)
  if (fixed) {
    // The retry passed on a different tree. Record the original result even if the fix has already been tested.
    await request('statuses/' + pr.head.sha, 'POST', {
      state: 'failure', context, description: 'Feature validation failed. Fixed in ' + head.slice(0, 7) + '.', target_url: commit
    })
    // A delayed publisher must never replace a completed check on the new revision.
    const latest = await request('commits/' + head + '/status?per_page=100')
    if (latest.statuses.some(s => s.context === context)) return
  }
  const outcome = state === 'failure' ? 'failed'
    : state === 'error' ? ([env.RESULT, env.BUILD, env.INSTALL].includes('cancelled') ? 'cancelled' : 'incomplete') : ''
  const summary = outcome ? 'Feature validation ' + outcome : description
  const checks = url + '/pull/' + pr.number + '/checks'
  await request('statuses/' + head, 'POST', {
    state, context, description: summary, target_url: fixed ? checks : run
  })

  const icon = { success: '✅', pending: '⚠️', failure: '❌', error: '⏹️' }[state]
  const heading = bot && state === 'success' ? summary : 'Nimba · ' + summary
  if (summary !== description) notes.unshift('**' + description + '.**')
  const links = bot && state === 'success'
    ? '[View automatic fix](' + commit + ') · [View validation run](' + run + ')'
    : (fixed ? '[Original ' + pr.head.sha.slice(0, 7) + '](' + url + '/commit/' + pr.head.sha + ') → ' : '') +
      '[' + head.slice(0, 7) + '](' + commit + ') · [View validation run](' + run + ') · [All checks](' + checks + ')'
  const body = [marker, '### ' + icon + ' ' + heading, ...notes, links].filter(Boolean).join('\n\n')
  try {
    await updateComment(request, pr.number, body, current)
  } catch {
    console.log('::warning::The commit status was recorded. Nimba could not update the PR comment. Check pull-requests: write.')
  }
}
