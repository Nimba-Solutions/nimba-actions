import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { readFileSync, realpathSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'

const bundledModel = JSON.parse(readFileSync(new URL('./bundled-model.json', import.meta.url), 'utf8')).model
const apex = /^force-app\/main\/default\/classes\/[A-Za-z][A-Za-z0-9_]{0,79}\.cls$/
const sha = /^[a-f0-9]{40}$/
const maxBytes = 32768
const mutation = `mutation($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) { commit { oid } }
}`

export class FixError extends Error {}

function check(condition) {
  if (!condition) throw new Error()
}

function git(...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 1024 * 1024,
  })
}

function implementation(bytes) {
  return bytes.length > 0 && bytes.length <= maxBytes && isUtf8(bytes) &&
    !/\b(isTest|testMethod)\b|\0/i.test(bytes.toString('utf8'))
}

function eligibleChanges(base, revision) {
  const diff = git('diff', '--raw', '-z', '--no-renames', base, revision, '--').toString().split('\0')
  for (let i = 0; i < diff.length - 1; i += 2) {
    const path = diff[i + 1]
    if (!/^:100644 100644 [a-f0-9]+ [a-f0-9]+ M$/.test(diff[i]) || !apex.test(path)) return false
    for (const ref of [base, revision]) {
      if (!implementation(git('cat-file', 'blob', ref + ':' + path))) return false
    }
  }
  return true
}

async function github(token, path, body) {
  const response = await fetch('https://api.github.com/' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  })
  check(response.ok)
  return response.json()
}

async function current(pr) {
  const { token, repo, number, actor, author, trigger, branch, base, head, merge, target } = pr
  const get = path => github(token, 'repos/' + repo + '/' + path)
  for (const user of new Set([actor, author, trigger])) {
    check(/^[\w-]+$/.test(user))
    const { permission } = await get('collaborators/' + user + '/permission')
    check(['admin', 'write'].includes(permission))
  }
  const ref = await get('branches/' + encodeURIComponent(branch))
  check(ref.protected === false && ref.commit.sha === head)
  const live = await get('pulls/' + number)
  check(live.state === 'open' && live.user.login === author && live.head.repo.full_name === repo &&
    live.base.repo.full_name === repo && live.head.ref === branch && live.base.ref === target &&
    live.head.sha === head && live.base.sha === base && live.merge_commit_sha === merge)
}

export async function authorizeFixes(token) {
  try {
    const env = process.env
    const { GITHUB_REPOSITORY: repo, GITHUB_ACTOR: actor, GITHUB_TRIGGERING_ACTOR: trigger,
      GITHUB_RUN_ID: run, GITHUB_SHA: merge } = env
    check(token && env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'pull_request' &&
      /^[\w-]+\/[\w.-]+$/.test(repo) && /^[1-9]\d*$/.test(run) && sha.test(merge))
    const { repository, pull_request: pull, action, sender, number } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
    const { head: { ref: branch, sha: head }, base: { ref: target, sha: base }, user: { login: author } } = pull
    check(Number.isSafeInteger(number) && number > 0 && number === pull.number && pull.state === 'open' &&
      env.GITHUB_REF === 'refs/pull/' + number + '/merge' &&
      env.GITHUB_WORKFLOW_REF === repo + '/.github/workflows/nimba-feature.yml@' + env.GITHUB_REF &&
      ['opened', 'reopened', 'synchronize', 'ready_for_review'].includes(action) &&
      sender.type === 'User' && sender.login === actor && pull.user.type === 'User' &&
      repository.full_name === repo && pull.head.repo.full_name === repo && pull.base.repo.full_name === repo &&
      target === repository.default_branch && branch !== target && branch &&
      !/^(refs|release|beta|nimba-repair|nimba\/repair)\//.test(branch) && sha.test(base) && sha.test(head))
    check(git('rev-list', '--parents', '-1', 'HEAD').toString().trim() === [merge, base, head].join(' ') &&
      !git('status', '--porcelain', '-z', '--untracked-files=all').length)
    // Mixed PRs still get normal validation, without model credentials or permission to edit.
    if (!eligibleChanges(base, merge) || !eligibleChanges(base, head)) return undefined
    const pr = { token, repo, number, actor, author, trigger, branch, base, head, merge, target, run }
    await current(pr)
    return pr
  } catch {
    throw new FixError('Could not verify the PR, writer permissions or clean merge checkout for automatic fixes.')
  }
}

export function selectModel(pr, env) {
  const manifest = git('cat-file', 'blob', pr.base + ':nimba.yml').toString('utf8')
  const bridge = join(dirname(env.NIMBA_CLI), '../recovery/ci.js')
  let choice
  try {
    const input = { manifest, bundledModel, provider: env.NIMBA_AI_PROVIDER, model: env.NIMBA_AI_MODEL }
    choice = JSON.parse(execFileSync(process.execPath, [bridge, 'settings'], {
      input: JSON.stringify(input), env: { PATH: env.PATH }, timeout: 30000, stdio: ['pipe', 'pipe', 'ignore'],
    }))
  } catch {
    throw new FixError('Check fix_options.provider and fix_options.model and install Nimba CLI 0.0.1 or later.')
  }
  if (choice.provider === 'local' && choice.model !== bundledModel) {
    throw new FixError('The runner bundles ' + bundledModel + '. Set fix_options.provider for a hosted model.')
  }
  if (choice.provider === 'openai-compatible' &&
      (!choice.endpoint?.startsWith('https://') || choice.endpoint !== env.NIMBA_AI_ENDPOINT)) {
    throw new FixError('Set NIMBA_AI_ENDPOINT to the HTTPS endpoint in fix_options.endpoint.')
  }
  const key = choice.provider === 'local' ? '' : env.NIMBA_AI_KEY
  if (choice.provider !== 'local' && !key) throw new FixError('Pass the NIMBA_AI_KEY secret to the feature workflow.')
  return { ...choice, key, node: process.execPath, bridge }
}

function verifiedChanges(events, { merge, head }) {
  const expected = new Map()
  for (const { files, blobs } of events) {
    check(Array.isArray(files) && files.length > 0 && files.length <= 5 &&
      new Set(files).size === files.length && blobs && typeof blobs === 'object' &&
      !Array.isArray(blobs) && Object.keys(blobs).length === files.length)
    for (const path of files) {
      check(typeof path === 'string' && apex.test(path) && Object.hasOwn(blobs, path) &&
        typeof blobs[path] === 'string' && /^[a-f0-9]{64}$/.test(blobs[path]))
      expected.set(path, blobs[path])
    }
  }
  check(expected.size <= 5 && git('rev-parse', 'HEAD').toString().trim() === merge)
  const changes = git('status', '--porcelain', '-z', '--untracked-files=all').toString().split('\0').slice(0, -1)
  if (changes.length !== expected.size) {
    const reports = changes.filter(line => /^\?\? test_results\.(xml|json)$/.test(line)).length
    const local = changes.filter(line => /^\?\? \.(?:sf|sfdx|nimba)\//.test(line)).length
    const hint = local ? 'Check the project’s ignore rules for local Salesforce and Nimba state.'
      : reports ? 'Disable test report files in this flow.' : 'Check for extra or missing files.'
    throw new FixError('No commit was made. Verified files: ' + expected.size + '. Changed files: ' + changes.length + '. ' + hint)
  }
  const additions = []
  const edits = []
  for (const [path, digest] of expected) {
    check(changes.includes(' M ' + path))
    const entry = git('ls-tree', '-z', head, '--', path)
    check(/^100644 blob [a-f0-9]{40}\t/.test(entry) && entry.equals(git('ls-tree', '-z', merge, '--', path)))
    check(realpathSync.native(path) === join(realpathSync.native('.'), path))
    const stat = lstatSync(path)
    check(stat.isFile() && stat.size <= maxBytes)
    const original = git('cat-file', 'blob', head + ':' + path)
    const bytes = readFileSync(path)
    check(implementation(original) && implementation(bytes))
    const content = bytes.toString('utf8').replaceAll('\r\n', '\n')
    if (content === original.toString('utf8').replaceAll('\r\n', '\n') ||
        createHash('sha256').update(content).digest('hex') !== digest) {
      throw new FixError('A corrected file differs from the verified digest or has no change. No commit was made.')
    }
    edits.push({ path, original: original.toString('utf8'), content })
    additions.push({ path, contents: Buffer.from(content).toString('base64') })
  }
  return { additions, edits }
}

export async function publishFix(pr, events, override) {
  let verified
  try {
    verified = verifiedChanges(events, pr)
  } catch (error) {
    if (error instanceof FixError) throw error
    throw new FixError('The working tree does not match the verified Apex fixes. No commit was made.')
  }
  const { additions, edits } = verified
  if (!additions.length) return
  let headline
  try {
    const manifest = git('cat-file', 'blob', pr.base + ':nimba.yml').toString('utf8')
    headline = execFileSync('/usr/bin/python3', ['-B', join(import.meta.dirname, 'bridge.py')], {
      input: JSON.stringify({ edits, manifest, override, settings: pr.settings }), encoding: 'utf8', timeout: 600000,
      env: { PATH: '/usr/bin:/bin', RUNNER_TEMP: process.env.RUNNER_TEMP }, stdio: ['pipe', 'pipe', 'ignore'],
    })
    check(headline && !/[\r\n]|nimba-(?:fix|recovery):|\[(?:skip (?:ci|actions)|(?:ci|actions) skip|no ci)\]|skip-checks:/i.test(headline))
  } catch {
    throw new FixError('Could not draft a safe commit subject. Check the model and commit instructions.')
  }
  const input = {
    branch: { repositoryNameWithOwner: pr.repo, branchName: pr.branch },
    expectedHeadOid: pr.head, fileChanges: { additions },
    message: { headline, body: 'nimba-fix: ' + pr.run + ' (PR #' + pr.number + ')' },
  }
  try {
    await current(pr)
    const result = await github(pr.token, 'graphql', { query: mutation, variables: { input } })
    const oid = result.data?.createCommitOnBranch?.commit?.oid
    check(!result.errors && sha.test(oid) && oid !== pr.head)
    return 'https://github.com/' + pr.repo + '/commit/' + oid
  } catch {
    throw new FixError('Could not confirm the fix commit. Check the current PR revision and branch write permissions.')
  }
}
