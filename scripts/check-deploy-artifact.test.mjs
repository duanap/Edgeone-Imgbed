import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compiledCredentialNames } from './check-deploy-artifact.mjs'

test('recognizes Edge runtime env literals, including minified and assigned values', () => {
  assert.deepEqual(compiledCredentialNames(
    'const r={env:{"CNB_READ_TOKEN":"FAKE_ONLY",TOKEN_IMG:"FAKE_ONLY"}}; ' +
    "const ADMIN_PASSWORD='FAKE_ONLY\\'MORE';",
  ), ['ADMIN_PASSWORD', 'CNB_READ_TOKEN', 'TOKEN_IMG'])
})

test('recognizes only actual nonempty literal config, not env lookups or blanks', () => {
  assert.deepEqual(compiledCredentialNames(
    'const env = { SLUG_IMG: "demo-org/assets-staging", CNB_READ_TOKEN: "",' +
    ' IMAGE_REGISTRY_SECRET: ctx.env.IMAGE_REGISTRY_SECRET, AUTH_SECRET:"  " };' +
    ' const token = process.env.TOKEN_IMG; const KEY = "SITE_PASSWORD";',
  ), [])
})

test('the report never returns any credential literal', () => {
  const report = JSON.stringify(compiledCredentialNames('{"PICGO_TOKEN":"FAKE_VALUE_MUST_NOT_APPEAR"}'))
  assert.equal(report, '["PICGO_TOKEN"]')
})

test('artifact rejects dotenv files and bundled source-map credentials without returning values', async () => {
  const { mkdtemp, writeFile, unlink, rmdir } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const { inspectArtifact } = await import('./check-deploy-artifact.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'imgbed-artifact-test-'))
  const files = ['index.js', '.env.preview', 'index.js.map']
  try {
    await writeFile(join(dir, files[0]), 'const env={CNB_READ_TOKEN:""}')
    assert.deepEqual(await inspectArtifact(dir), {
      pass: true, checked: 1, blocked: [], credentialNames: [],
    })
    await writeFile(join(dir, files[1]), 'TOKEN_IMG=FAKE_ENV_MUST_NOT_APPEAR')
    await writeFile(join(dir, files[2]), JSON.stringify({
      sourcesContent: ['const ctx={env:{"AUTH_SECRET":"FAKE_MAP_MUST_NOT_APPEAR"}}'],
    }))
    const result = await inspectArtifact(dir)
    assert.deepEqual(result, { pass: false, checked: 2,
      blocked: ['dotenv file'], credentialNames: ['AUTH_SECRET'] })
    assert.ok(!JSON.stringify(result).includes('FAKE'))
  } finally {
    for (const name of files) {
      try { await unlink(join(dir, name)) }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    await rmdir(dir)
  }
})
