import { appendFile } from 'node:fs/promises'
import { finalize } from './failure.mjs'
import { maxBytes } from './evidence.mjs'

export async function feedback(env, collect = finalize) {
  if (!/^[123]$/.test(env.ATTEMPT) || !/^[123]$/.test(env.LIMIT) || Number(env.ATTEMPT) >= Number(env.LIMIT)) {
    throw new Error('The repair attempt limit was reached. Review the failed validation.')
  }
  const result = await collect({ ...env, GITHUB_SHA: env.TESTED, NIMBA_BASE_SHA: env.GITHUB_SHA,
    NIMBA_PREPARE: 'success', NIMBA_SCRATCH: 'success', NIMBA_EXECUTE: 'failure', NIMBA_CLEANUP: 'success' })
  const json = JSON.stringify(result)
  if (result.outcome !== 'failed' || !result.evidence.some(f => f.code === 'DEPLOY_FAILED' && f.location?.path.endsWith('.cls'))
      || Buffer.byteLength(json) > maxBytes) throw new Error('No eligible Apex deployment error remains. Review the failed validation.')
  return json
}

if (import.meta.main) {
  try {
    const result = await feedback(process.env)
    await appendFile(process.env.GITHUB_OUTPUT, 'feedback=' + result + '\n')
  } catch (error) {
    console.error('::error::' + error.message)
    process.exitCode = 1
  }
}
