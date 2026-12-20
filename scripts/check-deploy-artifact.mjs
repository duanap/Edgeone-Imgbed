// A local guard against the project credentials copied as literals by a build.
// It detects known config names and dotenv files, not arbitrary obfuscated secrets.
import { lstat, readFile, readdir } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const secretKeys = [
  'ADMIN_PASSWORD', 'AUTH_SECRET', 'BACKUP_ORIGIN_SECRET', 'BACKUP_SYNC_SECRET',
  'CNB_BRIDGE_LOOKUP_SECRET', 'CNB_READ_TOKEN', 'IMAGE_REGISTRY_SECRET', 'PICGO_TOKEN', 'SITE_PASSWORD', 'TOKEN_IMG',
]
const inlineSecret = new RegExp(
  '(?:^|[\\s{,;])(?:["\x27]?)(' + secretKeys.join('|') + ')' +
  '(?:["\x27]?)\\s*[:=]\\s*(?:"((?:\\\\.|[^"\\\\])*)"|\x27((?:\\\\.|[^\x27\\\\])*)\x27)', 'gm',
)
const textExtensions = new Set(['.js', '.cjs', '.mjs', '.map', '.json', '.html', '.css', '.txt'])
const maxFileBytes = 32 * 1024 * 1024

export function compiledCredentialNames(source) {
  return [...new Set(Array.from(source.matchAll(inlineSecret))
    .filter((hit) => (hit[2] ?? hit[3]).trim() !== '')
    .map((hit) => hit[1]))].sort()
}

export async function inspectArtifact(artifact) {
  const problems = new Set(), credentialNames = new Set()
  let checked = 0
  async function walk(path, name = '') {
    if (/^\.env(?:\.|$)/i.test(name)) {
      // Stop at the name. Never open an environment file.
      problems.add('dotenv file')
      return
    }
    const entry = await lstat(path)
    if (entry.isSymbolicLink()) { problems.add('symbolic link'); return }
    if (entry.isDirectory()) {
      for (const part of await readdir(path)) await walk(join(path, part), part)
      return
    }
    if (!entry.isFile()) { problems.add('non-regular file'); return }
    const extension = extname(name).toLowerCase()
    if (!textExtensions.has(extension)) return
    if (entry.size > maxFileBytes) { problems.add('unscanned oversized text file'); return }
    const source = await readFile(path, 'utf8')
    for (const key of compiledCredentialNames(source)) credentialNames.add(key)
    if (extension === '.map') {
      try {
        for (const content of JSON.parse(source).sourcesContent ?? []) {
          if (typeof content === 'string') {
            for (const key of compiledCredentialNames(content)) credentialNames.add(key)
          }
        }
      } catch { problems.add('unreadable source map') }
    }
    checked += 1
  }
  const target = resolve(artifact)
  if (!(await lstat(target)).isDirectory()) throw new Error('Expected an artifact directory, not a file or a link')
  await walk(target)
  if (!checked) problems.add('no scannable artifact files')
  return { pass: problems.size === 0 && credentialNames.size === 0, checked,
    blocked: [...problems].sort(), credentialNames: [...credentialNames].sort() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const dirs = process.argv.slice(2)
    if (!dirs.length) throw new Error('Pass the final compiled artifact directory')
    const reports = await Promise.all(dirs.map(inspectArtifact))
    console.log(JSON.stringify(reports, null, 2))
    if (reports.some((report) => !report.pass)) process.exitCode = 1
  } catch {
    // Never print filesystem exceptions: their paths may include sensitive names.
    console.error('Artifact safety check could not finish. Do not upload.')
    process.exitCode = 1
  }
}
