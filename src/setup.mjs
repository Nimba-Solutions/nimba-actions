import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, appendFile, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const releases = 'https://api.github.com/repos/Nimba-Solutions/nimba/releases'

function exactVersion(value) {
  const match = /^(\d+\.\d+\.\d+)(?:-([a-zA-Z0-9.-]+))?$/.exec(value)
  if (!match) return false
  const parts = match[1].split('.')
  if (match[2]) parts.push(...match[2].split('.'))
  return parts.every(part => part && !/^0\d+$/.test(part))
}

async function download(request, version, token, name) {
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' }
  const release = await request(releases + '/tags/v' + version, { headers, redirect: 'error' })
  if (!release.ok) throw new Error('Release unavailable')
  const asset = (await release.json()).assets.find(item => item.name === name)
  if (!Number.isSafeInteger(asset?.id)) throw new Error('Asset unavailable')
  let response = await request(releases + '/assets/' + asset.id, {
    headers: { ...headers, Accept: 'application/octet-stream' },
    redirect: 'manual',
  })
  // GitHub can redirect to a signed URL. Only send the token to the API.
  if (response.status === 302) {
    const url = new URL(response.headers.get('location'))
    if (url.protocol !== 'https:') throw new Error('Invalid asset URL')
    response = await request(url, { redirect: 'error' })
  }
  if (!response.ok) throw new Error('Download failed')
  return Buffer.from(await response.arrayBuffer())
}

export async function setup(env = process.env, request = fetch, run = spawnSync) {
  const { NIMBA_VERSION: version, SF_VERSION: sfVersion, NIMBA_RUNTIME_TOKEN: token } = env
  for (const [input, value] of [['version', version], ['sf-version', sfVersion]]) {
    if (!exactVersion(value)) throw new Error('Pin ' + input + ' to an exact version without a leading v.')
  }
  if (!/^[0-9a-f]{64}$/i.test(env.NIMBA_SHA256)) throw new Error('Provide a 64-digit hexadecimal sha256.')
  if (!token?.trim()) throw new Error('Provide a runtime-token with read access to Nimba releases.')

  const name = 'nimba-' + version + '.tgz'
  const bytes = await download(request, version, token, name).catch(() => {
    throw new Error('Could not download ' + name + '. Check the release and runtime-token permissions.')
  })
  if (createHash('sha256').update(bytes).digest('hex') !== env.NIMBA_SHA256.toLowerCase()) {
    throw new Error('SHA-256 mismatch for ' + name + '. Installation stopped.')
  }

  const dir = await mkdtemp(join(env.RUNNER_TEMP, 'nimba-'))
  const file = join(dir, name)
  await writeFile(file, bytes)
  const install = run('npm', [
    'install', '--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund', '--no-save',
    '--no-package-lock', file, '@salesforce/cli@' + sfVersion, '@actions/artifact@6.3.1',
  ], {
    cwd: dir,
    env: { PATH: env.PATH, HOME: dir },
    stdio: 'ignore',
  })
  if (install.status !== 0) throw new Error('npm could not install Nimba and the Salesforce CLI. Check sf-version and npm registry access.')
  const cli = join(dir, 'node_modules', 'nimba', 'dist', 'cli', 'index.js')
  const bin = join(dir, 'node_modules', '.bin')
  await access(cli)
  await access(join(bin, 'sf'))
  await appendFile(env.GITHUB_ENV, 'NIMBA_CLI=' + cli + '\n')
  await appendFile(env.GITHUB_PATH, bin + '\n')
}

if (import.meta.main) {
  try {
    await setup()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
