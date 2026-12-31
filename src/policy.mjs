import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

const [, , cli, manifest] = process.argv
const { recoveryConfig } = createRequire(cli)('@db-lyon/flowkit/recovery')
const config = recoveryConfig(readFileSync(manifest, 'utf8'))
if (config.enabled === false || config.mode !== 'repair' || config.apply !== 'commit') {
  throw new Error('Enable heal in repair mode with apply set to commit on the default branch.')
}
console.log(config.max_attempts)
