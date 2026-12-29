import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const [, , cli, manifest] = process.argv
const { recoveryConfig } = createRequire(cli)('@db-lyon/flowkit/recovery')
const config = recoveryConfig(readFileSync(manifest, 'utf8'))
if (config.mode !== 'repair' || config.apply !== 'commit') {
  throw new Error('Commit recovery needs mode: repair and apply: commit on the default branch.')
}
console.log(config.max_attempts)
