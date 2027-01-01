import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createInterface } from 'node:readline'
import { artifactStore } from './turn-artifacts.mjs'

const digest = input => createHash('sha256').update(input).digest('hex')
const limit = 1024 * 1024

// Keep the PR checkout, runner paths, tokens and model prompts out of the journal.
export function sessionFor(pr, env) {
  const { provider, model, endpoint } = pr.settings
  return digest(JSON.stringify(['nimba-fix-v1', env.GITHUB_REPOSITORY_ID, pr.repo, pr.run, pr.number,
    env.GITHUB_WORKFLOW_REF, env.GITHUB_JOB, pr.base, pr.head, pr.merge, provider, model, endpoint,
    env.NIMBA_FIX_RUNTIME]))
}

function seal(key, name, content) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(name))
  return Buffer.concat([iv, cipher.update(content), cipher.final(), cipher.getAuthTag()])
}

function open(key, name, bytes) {
  if (bytes.length <= 28 || bytes.length > limit + 28) throw new Error('Invalid checkpoint size')
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(name))
  cipher.setAuthTag(bytes.subarray(-16))
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()])
}

export async function createTurns(pr, env, secret, store) {
  if (!/^[0-9a-f]{64}$/i.test(secret)) throw new Error('Invalid checkpoint key')
  const key = Buffer.from(secret, 'hex')
  const session = sessionFor(pr, env)
  const require = createRequire(env.NIMBA_CLI)
  const { DurableSessions } = await import(pathToFileURL(require.resolve('@db-lyon/flowkit/durable')))
  const directory = await mkdtemp(join(env.RUNNER_TEMP, 'nimba-turns-'))
  const journal = await DurableSessions.open(join(directory, 'turns.sqlite'))
  const artifacts = store ?? artifactStore(pr, env, require, directory)
  let active
  let sequence = 0

  async function lookup(request) {
    if (active || ++sequence > 6 || !/^[a-f0-9]{64}$/.test(request)) throw new Error('Invalid request')
    const id = createHmac('sha256', key).update(JSON.stringify([session, sequence, request])).digest('hex')
    const name = 'nimba-turn-' + id
    const { created } = await journal.begin(session, id, { request })
    if (!created) throw new Error('Duplicate turn')
    const bytes = await artifacts.read(name)
    if (!bytes) {
      active = { name, id }
      return null
    }
    const content = open(key, name, bytes)
    await journal.finish(session, id, { sealed: bytes.toString('base64') })
    return content.toString('base64')
  }

  async function save(value) {
    if (!active || typeof value !== 'string') throw new Error('Unexpected response')
    const { id, name } = active
    const content = Buffer.from(value, 'base64')
    if (!content.length || content.length > limit) throw new Error('Invalid completion')
    const sealed = seal(key, name, content)
    const done = await journal.finish(session, id, { sealed: sealed.toString('base64') })
    await artifacts.write(name, Buffer.from(done.output.sealed, 'base64'))
    active = undefined
    return true
  }

  async function close() {
    try { await journal.close() } finally { await rm(directory, { recursive: true, force: true }) }
  }
  return { lookup, save, close }
}

// The model bridge alone inherits this socket. It never receives the checkpoint key.
export async function serveTurns(socket, pr, secret, env = process.env, store) {
  let turns
  try {
    for await (const line of createInterface({ input: socket })) {
      if (line.length > 2 * limit) throw new Error('Oversized turn')
      turns ??= await createTurns(pr, env, secret, store)
      const message = JSON.parse(line)
      const result = message.request ? await turns.lookup(message.request) : await turns.save(message.response)
      if (message.request && result) console.log('Resumed a completed model response. Revalidating against this checkout.')
      socket.write(JSON.stringify(result) + '\n')
    }
  } finally {
    socket.destroy()
    await turns?.close()
  }
}
