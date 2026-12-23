import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { finalizeMakersPreviewArtifact } from './finalize-makers-preview-artifact.mjs'

async function createArtifact(t) {
  const base = await realpath(tmpdir())
  const parent = await mkdtemp(join(base, 'imgbed-artifact-fixture-'))
  t.after(async () => {
    const resolved = await realpath(parent)
    const withinBase = relative(base, resolved)
    if (!/^imgbed-artifact-fixture-[A-Za-z0-9]+$/.test(withinBase) || isAbsolute(withinBase))
      throw new Error('refusing to clean anything outside this test fixture')
    await rm(resolved, { recursive: true, force: true })
  })
  const dir = join(parent, '.edgeone')
  for (const child of ['assets', 'edge-functions', 'cloud-functions/api-node'])
    await mkdir(join(dir, child), { recursive: true })
  await writeFile(join(dir, 'assets/index.html'), '<h1>local</h1>')
  await writeFile(join(dir, 'cloud-functions/api-node/config.json'), JSON.stringify({
    routes: ['^/api$', '^/api/(.*)$'].map(src => ({ src, isFramework: true })),
  }))
  await writeFile(join(dir, 'cloud-functions/api-node/index.mjs'), "// /upload/img /upload/picgo /private-cnb-origin\n")
  await writeFile(join(dir, 'edge-functions/config.json'), JSON.stringify({
    routes: ['^/image-records$', '^/i/(.*)$', '^/o/(.*)$', '^/t/(.*)$'].map(src => ({ src })), middleware: null,
  }))
  await writeFile(join(dir, 'edge-functions/index.js'), 'function usercode() {}')
  return dir
}
test('combines compiled manifests, adds exact SPA rewrites and injects the Edge hook only once', async (t) => {
  const dir = await createArtifact(t)
  assert.deepEqual(await finalizeMakersPreviewArtifact(dir), {
    localOnly: true, staticRewrites: 5, apiAndEdgeRoutes: 6, scannedFiles: 6,
  })
  await finalizeMakersPreviewArtifact(dir)
  const edge = await readFile(join(dir, 'edge-functions/index.js'), 'utf8')
  assert.equal(edge, "import 'hooks'; function usercode() {}")
  const map = JSON.parse(await readFile(join(dir, 'routes.json'), 'utf8'))
  assert.equal(map.routes[0].handle, 'filesystem')
  assert.deepEqual(map.conf.rewrites.map(x => x.source), ['/login', '/admin', '/settings', '/backup', '/orphan'])
})
test('rejects the old read-only preview without altering it', async (t) => {
  const dir = await createArtifact(t)
  await writeFile(join(dir, 'cloud-functions/api-node/index.mjs'), "// /upload/img /upload/picgo /private-cnb-origin login-preview-read-only\n")
  await assert.rejects(finalizeMakersPreviewArtifact(dir), /intentionally read-only/)
  await assert.rejects(readFile(join(dir, 'routes.json')), { code: 'ENOENT' })
})
test('does not replace an existing nonmatching route manifest', async (t) => {
  const dir = await createArtifact(t)
  await writeFile(join(dir, 'routes.json'), '{}')
  await assert.rejects(finalizeMakersPreviewArtifact(dir), /existing route manifest/)
  assert.equal(await readFile(join(dir, 'routes.json'), 'utf8'), '{}')
})
test('blocks a credential-literal fixture before making a publishable bundle', async (t) => {
  const dir = await createArtifact(t)
  await writeFile(join(dir, 'edge-functions/index.js'), 'function usercode() {};\nconst env = { TOKEN_IMG: "only-a-synthetic-fixture" };')
  await assert.rejects(finalizeMakersPreviewArtifact(dir), /artifact safety check/)
  await assert.rejects(readFile(join(dir, 'routes.json')), { code: 'ENOENT' })
})
