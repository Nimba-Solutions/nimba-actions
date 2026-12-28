import { spawnSync } from 'node:child_process'

export function auth(env = process.env, run = spawnSync) {
  const url = env.NIMBA_AUTH_URL?.trim()
  const alias = env.NIMBA_ALIAS ?? 'devhub'
  const hub = env.NIMBA_DEV_HUB ?? 'true'
  if (!url || /[\r\n]/.test(url)) throw new Error('Provide one SFDX auth URL in auth-url.')
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(alias)) throw new Error('Invalid org alias.')
  if (!['true', 'false'].includes(hub)) throw new Error('Set dev-hub to true or false.')

  const args = ['org', 'login', 'sfdx-url', '--alias', alias, '--json']
  if (hub === 'true') args.push('--set-default-dev-hub')
  args.push('--sfdx-url-stdin', '-')
  const result = run('sf', args, {
    cwd: env.HOME,
    env: { PATH: env.PATH, HOME: env.HOME, CI: 'true' },
    input: url + '\n',
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  if (result.error?.code === 'ENOENT') throw new Error('Run setup to install the Salesforce CLI before auth.')
  if (result.status !== 0) throw new Error('Salesforce login failed. Check the SFDX auth URL and org access.')
}

if (import.meta.main) {
  try {
    auth()
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
