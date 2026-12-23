// Prepare the local, already compiled Makers upload artifact; this never deploys.
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspectArtifact } from './check-deploy-artifact.mjs'

const cloudRoutes = ['^/api$', '^/api/(.*)$']
const edgeRoutes = ['^/image-records$', '^/i/(.*)$', '^/o/(.*)$', '^/t/(.*)$']
const appPaths = ['/login', '/admin', '/settings', '/backup', '/orphan']
const hook = "import 'hooks'; "
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const expectedRouteShape = (value, expected, isCloud) => {
  if (!Array.isArray(value.routes) || !same(value.routes.map(x => x.src).sort(), [...expected].sort()) ||
      value.routes.some(x => Object.keys(x).some(k => !['src', ...(isCloud ? ['isFramework'] : [])].includes(k)) ||
        (isCloud && x.isFramework !== true))) throw new Error('unexpected Makers route configuration')
}

export async function finalizeMakersPreviewArtifact(input) {
  const dir = resolve(input)
  if (basename(dir) !== '.edgeone') throw new Error('expected an already compiled .edgeone directory')
  if (!(await lstat(join(dir, 'assets', 'index.html'))).isFile()) throw new Error('compiled frontend missing')
  const prior = await inspectArtifact(dir)
  if (!prior.pass) throw new Error('compiled credential or artifact safety check failed')
  const read = (name) => readFile(join(dir, name), 'utf8')
  const [cloudConf, edgeConf, cloud, edge] = await Promise.all([
    read('cloud-functions/api-node/config.json'), read('edge-functions/config.json'),
    read('cloud-functions/api-node/index.mjs'), read('edge-functions/index.js'),
  ])
  expectedRouteShape(JSON.parse(cloudConf), cloudRoutes, true)
  const edgeConfig = JSON.parse(edgeConf)
  expectedRouteShape(edgeConfig, edgeRoutes, false)
  if (edgeConfig.middleware) throw new Error('unexpected staged Edge middleware')
  if (['login-preview-read-only', 'Read-only preview: uploads and management are disabled'].some(text => cloud.includes(text)))
    throw new Error('this is the intentionally read-only login preview, not the write candidate')
  if (!['/upload/img', '/upload/picgo', '/private-cnb-origin'].every(path => cloud.includes(path)))
    throw new Error('compiled upload or private-read route missing')
  if (!edge.includes('function usercode(')) throw new Error('unrecognized compiled Edge runtime')

  const manifest = {
    version: 3,
    // Same filesystem/Cloud/Edge precedence as the isolated reference deployment.
    routes: [
      { handle: 'filesystem' },
      { src: cloudRoutes[0], isFramework: true, 'server-name': 'api-node' },
      { src: edgeRoutes[0], 'server-name': 'edge' },
      { src: cloudRoutes[1], isFramework: true, 'server-name': 'api-node' },
      ...edgeRoutes.slice(1).map(src => ({ src, 'server-name': 'edge' })),
    ],
    // Exact, internal SPA paths only: never rewrite API or asset routes.
    conf: { rewrites: appPaths.map(source => ({ source, destination: '/index.html' })) },
  }
  let previous
  try {
    previous = await read('routes.json')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (previous !== undefined && !same(JSON.parse(previous), manifest))
    throw new Error('existing route manifest does not match the isolated candidate')
  if (previous === undefined)
    await writeFile(join(dir, 'routes.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' })
  if (!edge.startsWith(hook) && !edge.startsWith("import 'hooks';\n"))
    await writeFile(join(dir, 'edge-functions', 'index.js'), hook + edge)
  const final = await inspectArtifact(dir)
  if (!final.pass) throw new Error('final artifact safety check failed')
  return { localOnly: true, staticRewrites: appPaths.length, apiAndEdgeRoutes: manifest.routes.length - 1, scannedFiles: final.checked }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('pass the separate compiled .edgeone directory')
    console.log(JSON.stringify(await finalizeMakersPreviewArtifact(process.argv[2])))
  } catch (error) {
    // A filesystem exception may contain an environment path. Report only the known guard messages.
    console.error(error?.code ? 'could not inspect the local Makers artifact' : error.message)
    process.exitCode = 1
  }
}
