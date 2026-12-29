import { test } from 'node:test'
import assert from 'node:assert/strict'
import { changes, collect } from '../publish/notes.mjs'

const beta = (version, body) => ({ tag_name: 'beta/' + version, body })
const link = 'https://test.salesforce.com/packaging/installPackage.apexp?p0=04t000000000000'
const install = '[Install in a sandbox or scratch org](' + link + ')'
const history = [
  beta('7.15.3.42', 'future'),
  beta('7.14.3.42', 'second\n\n<!-- nimba:installation -->\n## Installation\n' + install),
  beta('7.13.3.42', 'first\r\n\r\n## Test the beta\r\n\r\n' + install),
  { ...beta('7.12.3.42', 'draft'), draft: true },
  { tag_name: 'release/7.9.3.42' },
  beta('7.9.3.42', 'old'),
]

test('promotions include the selected beta and intervening betas in numeric order', () => {
  assert.deepEqual(collect(history, 'release', '7.14.3.42'), {
    from: 'release/7.9.3.42', notes: 'first\n\nsecond',
  })
  assert.throws(() => collect(history, 'release', '7.16.3.42'), /Missing beta/)
})

test('beta comparisons start at the preceding package version', () => {
  assert.equal(collect(history, 'beta', '7.14.3.42').from, 'beta/7.13.3.42')
  assert.equal(collect(history, 'beta', '7.10.3.42').from, 'release/7.9.3.42')
})

test('keep authored installation guidance and omit old publisher links and repeated notes', () => {
  assert.equal(changes('## Installation\nChoose a site.'), '## Installation\nChoose a site.')
  assert.equal(changes('change\n# Installation Info\n\nSandbox & Scratch Orgs:\n' + link), 'change')
  assert.equal(changes(install), '')
  assert.equal(collect([beta('1.0.0.1', 'same'), beta('1.1.0.1', 'same')], 'release', '1.1.0.1').notes, 'same')
})
