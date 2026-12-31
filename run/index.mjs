// GitHub uppercases action input names but preserves their hyphens.
for (const name of ['FLOW', 'CAPTURE-FAILURE', 'HEAL', 'HEAL-MODE', 'TASK', 'ORG', 'PACKAGE-HUB-ID', 'DELETE-ORG', 'OPTIONS', 'OUTPUTS']) {
  const input = 'INPUT_' + name
  const setting = 'NIMBA_' + name.replaceAll('-', '_')
  if (process.env[input] === undefined) delete process.env[setting]
  else process.env[setting] = process.env[input]
  delete process.env[input]
}

await import('../src/run.mjs')
