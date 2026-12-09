// Guards for the build pipeline's pins (scripts/postinstall.sh and the scripts it runs).
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')

test('scripts/upstream-commit matches the upstream submodule commit', () => {
  const pinned = read('scripts/upstream-commit').trim()
  const gitlink = Bun.spawnSync(['git', 'ls-files', '--stage', 'upstream'], { cwd: root }).stdout.toString()
  expect(gitlink).toStartWith(`160000 ${pinned} `)
})

test('the root package.json has no upstream dependencies', () => {
  const pkg = JSON.parse(read('package.json'))
  // acdev check flags some of them (bcrypt); upstream's own dependencies live in upstream/node_modules
  expect(Object.keys(pkg.dependencies ?? {})).toEqual(['@embedded-postgres/linux-x64'])
  expect(pkg.trustedDependencies).toEqual(['@embedded-postgres/linux-x64'])
  expect(pkg.scripts.postinstall).toBe('sh scripts/postinstall.sh')
})

test('every download is sha256-pinned', () => {
  for (const [script, names] of [
    ['scripts/client-release.sh', ['SHA256']],
    ['scripts/valkey.sh', ['SHA256']],
    ['scripts/ffmpeg.sh', ['FFMPEG_SHA256', 'FFPROBE_SHA256']]
  ] as const) {
    const src = read(script)
    for (const name of names) expect(src).toMatch(new RegExp(`^${name}=[0-9a-f]{64}\\b`, 'm'))
  }
})

// LICENSE-BUNDLED.md quotes the shipped ffmpeg's configuration and the libraries of the build's notes (GPL source
// offer): they must stay those of the binaries scripts/ffmpeg.sh installs.
const ffmpeg = join(root, 'vendor/ffmpeg/bin/ffmpeg')
test.skipIf(!Bun.file(ffmpeg).size)('LICENSE-BUNDLED.md quotes the shipped ffmpeg configuration and library versions', () => {
  const doc = read('LICENSE-BUNDLED.md')
  for (const bin of ['ffmpeg', 'ffprobe']) {
    const version = Bun.spawnSync([join(root, 'vendor/ffmpeg/bin', bin), '-version']).stdout.toString()
    const configuration = version.split('\n').find(l => l.startsWith('configuration: '))
    expect(configuration).toBeDefined()
    expect(doc).toContain(configuration!)
  }
  for (const m of read('licenses/ffmpeg-build-README.txt').matchAll(/^\s+(lib[\w-]+): (\S+)/gm)) {
    expect(doc).toContain(`| ${m[1]} | ${m[2]} |`)
  }
})
