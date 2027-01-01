import { writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { findPackageJSON } from 'node:module'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const maxArchive = 1100000

async function bounded(response) {
  if (!response.ok) throw new Error('Artifact unavailable')
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.length
    if (total > maxArchive) throw new Error('Archive too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export function artifactStore(pr, env, require, directory) {
  const headers = { Authorization: 'Bearer ' + pr.token, Accept: 'application/vnd.github+json' }
  const root = 'https://api.github.com/repos/' + pr.repo + '/actions/'
  const get = path => fetch(root + path, { headers, redirect: 'manual', signal: AbortSignal.timeout(15000) })

  async function read(name) {
    const result = await get('runs/' + pr.run + '/artifacts?name=' + name)
    if (!result.ok) throw new Error('Cannot list workflow artifacts')
    const { artifacts } = await result.json()
    const item = artifacts.find(a => a.name === name && !a.expired)
    if (!item) return
    if (!Number.isSafeInteger(item.id) || item.size_in_bytes > maxArchive) throw new Error('Invalid artifact')
    const response = await get('artifacts/' + item.id + '/zip')
    const target = new URL(response.headers.get('location'))
    if (response.status !== 302 || target.protocol !== 'https:') throw new Error('Invalid artifact URL')
    const bytes = await bounded(await fetch(target, { redirect: 'error', signal: AbortSignal.timeout(20000) }))
    const zip = await require('jszip').loadAsync(bytes)
    const entry = zip.file('turn')
    if (!entry || Object.keys(zip.files).length !== 1) throw new Error('Unexpected archive')
    return bounded({ ok: true, body: new Readable().wrap(entry.nodeStream()) })
  }

  async function write(name, bytes) {
    const root = dirname(findPackageJSON('@actions/artifact', env.NIMBA_CLI))
    const { default: client } = await import(pathToFileURL(join(root, 'lib/artifact.js')))
    const path = join(directory, 'turn')
    await writeFile(path, bytes, { mode: 0o600 })
    const result = await client.uploadArtifact(name, [path], directory, { retentionDays: 1, compressionLevel: 0 })
    if (!result.id) throw new Error('No artifact receipt')
  }

  return { read, write }
}
