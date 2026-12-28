import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { auth } from '../src/auth.mjs'
import { setup } from '../src/setup.mjs'

const bytes = Buffer.from('test release')
const inputs = {
  NIMBA_VERSION: '0.1.0-beta.2',
  NIMBA_SHA256: createHash('sha256').update(bytes).digest('hex'),
  NIMBA_RUNTIME_TOKEN: 'private-token',
  SF_VERSION: '2.100.1',
  PATH: 'test-path',
  NPM_TOKEN: 'private-registry-token',
}
const name = 'nimba-0.1.0-beta.2.tgz'
const release = () => Response.json({ assets: [{ name: 'other', id: 5 }, { name, id: 9 }] })

test('setup verifies a private release and installs both tools outside the workspace', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bootstrap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { ...inputs, RUNNER_TEMP: dir, GITHUB_PATH: join(dir, 'path'), GITHUB_ENV: join(dir, 'env') }
  const calls = []
  const responses = [release(), Response.redirect('https://assets.example/asset'), new Response(bytes)]
  function request(url, options) {
    calls.push([String(url), options])
    return responses.shift()
  }
  let cli, bin
  function install(command, args, options) {
    const root = options.cwd
    assert.equal(dirname(root), dir)
    assert.deepEqual(options.env, { PATH: inputs.PATH, HOME: root })
    assert.equal(command, 'npm')
    assert.equal(args[0], 'install')
    assert.equal(args[args.indexOf('--prefix') + 1], root)
    assert.ok(args.includes('--ignore-scripts'))
    assert.ok(args.includes('@salesforce/cli@2.100.1'))
    assert.ok(args.includes(join(root, name)))
    assert.deepEqual(readFileSync(join(root, name)), bytes)
    cli = join(root, 'node_modules', 'nimba', 'dist', 'cli', 'index.js')
    bin = join(root, 'node_modules', '.bin')
    mkdirSync(dirname(cli), { recursive: true })
    mkdirSync(bin)
    writeFileSync(cli, '')
    writeFileSync(join(bin, 'sf'), '')
    return { status: 0 }
  }
  await setup(env, request, install)
  const api = 'https://api.github.com/repos/Nimba-Solutions/nimba/releases'
  assert.deepEqual(calls.map(([url]) => url), [
    api + '/tags/v0.1.0-beta.2', api + '/assets/9', 'https://assets.example/asset',
  ])
  for (const [, options] of calls.slice(0, 2)) assert.equal(options.headers.Authorization, 'Bearer private-token')
  assert.equal(calls[1][1].redirect, 'manual')
  assert.equal(calls[2][1].headers, undefined)
  assert.equal(await readFile(env.GITHUB_ENV, 'utf8'), 'NIMBA_CLI=' + cli + '\n')
  assert.equal(await readFile(env.GITHUB_PATH, 'utf8'), bin + '\n')
})

test('setup rejects unpinned inputs before downloading', async () => {
  for (const invalid of [
    { NIMBA_VERSION: 'v1.0.0' }, { NIMBA_VERSION: '1.0.0-beta.01' },
    { SF_VERSION: 'latest' }, { SF_VERSION: '^1.0.0' }, { NIMBA_SHA256: '' },
  ]) {
    await assert.rejects(setup({ ...inputs, ...invalid }, assert.fail), /exact version|hexadecimal/)
  }
})

test('setup stops before installation when the digest differs and hides failed signed URLs', async () => {
  const responses = [release(), new Response('wrong release')]
  await assert.rejects(setup(inputs, () => responses.shift(), assert.fail), /SHA-256 mismatch/)
  await assert.rejects(setup(inputs, () => { throw new Error('private-token') }), error => {
    assert.match(error.message, /Could not download/)
    assert.doesNotMatch(error.message, /private-token/)
    return true
  })
})

test('auth passes the URL only through stdin and sets the Dev Hub by default', () => {
  const env = { ...inputs, HOME: 'home', NIMBA_AUTH_URL: 'sensitive-url' }
  auth(env, (command, args, options) => {
    assert.equal(command, 'sf')
    assert.deepEqual(args, ['org', 'login', 'sfdx-url', '--alias', 'devhub', '--json', '--set-default-dev-hub', '--sfdx-url-stdin', '-'])
    assert.equal(options.input, 'sensitive-url\n')
    assert.deepEqual(options.stdio, ['pipe', 'ignore', 'ignore'])
    assert.deepEqual(options.env, { HOME: 'home', PATH: inputs.PATH, CI: 'true' })
    return { status: 0 }
  })
})

test('auth supports non-hub aliases and suppresses Salesforce error output', () => {
  const env = { NIMBA_AUTH_URL: 'sensitive-url', NIMBA_ALIAS: 'dev', NIMBA_DEV_HUB: 'false' }
  assert.throws(() => auth(env, (_, args) => {
    assert.ok(args.includes('dev'))
    assert.ok(!args.includes('--set-default-dev-hub'))
    return { status: 1, stderr: 'sensitive-url', stdout: 'sensitive-url' }
  }), /^Error: Salesforce login failed\. Check the SFDX auth URL and org access\.$/)
  assert.throws(() => auth({ ...env, NIMBA_ALIAS: '--help' }, assert.fail), /alias/)
})
