import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true })

// Old publishers put the installation links at the end without a heading.
export function changes(body = '') {
  const text = (body ?? '').replaceAll('\r', '')
  const marker = '<!-- nimba:installation -->'
  if (text.includes(marker)) return text.split(marker)[0].trim()
  return text
    .replace(/^(?:#{1,3} (?:Installation(?: Info)?|Test the beta)[ \t]*\n\s*)?(?:(?:Sandbox & Scratch Orgs:\s*|\[Install in a sandbox or scratch org\]\()https:\/\/test\.salesforce\.com\/packaging\/installPackage\.apexp\?p0=04t)[\s\S]*$/im, '')
    .trim()
}

export function collect(releases, channel, number) {
  const history = releases.filter(r => !r.draft && /^(beta|release)\/\d+\.\d+\.\d+\.\d+$/.test(r.tag_name))
    .map(r => ({ ...r, version: r.tag_name.split('/')[1] }))
    .filter(r => compare(r.version, number) < 0 || (channel === 'release' && r.tag_name === 'beta/' + number))
    .sort((a, b) => compare(a.version, b.version) || a.tag_name.localeCompare(b.tag_name))
  const previous = history.findLastIndex(r => r.tag_name.startsWith('release/'))
  const betas = history.slice(previous + 1)
  if (channel === 'release' && betas.at(-1)?.version !== number) {
    throw new Error('Missing beta release for ' + number)
  }
  const notes = [...new Set(betas.map(r => changes(r.body)).filter(Boolean))]
  return {
    from: (channel === 'beta' ? history.at(-1) : history[previous])?.tag_name ?? '',
    notes: channel === 'beta' ? '' : notes.join('\n\n'),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pages = JSON.parse(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(collect(pages.flat(), process.env.CHANNEL, process.env.NUMBER)))
}
