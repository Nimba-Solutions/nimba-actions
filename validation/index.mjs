import { appendFile, readFile } from 'node:fs/promises'
import { reportValidation } from '../src/validation.mjs'

const env = process.env
async function request(path, method = 'GET', body) {
  const response = await fetch(env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + '/' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { Authorization: 'Bearer ' + env.GH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  if (!response.ok) throw new Error('HTTP ' + response.status)
  return response.json()
}

try {
  const markdown = await reportValidation(env, JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8')), request)
  if (markdown && env.GITHUB_STEP_SUMMARY && !env.FIXED_SHA) {
    await appendFile(env.GITHUB_STEP_SUMMARY, markdown + '\n')
  }
} catch {
  console.error('::error::Nimba could not confirm the PR revision or publish its status. Check statuses: write and pull-requests: write on the caller, then rerun validation.')
  process.exitCode = 1
}
