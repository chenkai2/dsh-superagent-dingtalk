/** The folder picker's read-only listing: one directory's subdirectories, and the reason in place of a failure. */
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { BROWSE_LIMIT, browse } from '../src/app/browse.ts'

const made: string[] = []
function temp(): string {
  const path = mkdtempSync(join(tmpdir(), 'dsh-browse-'))
  made.push(path)
  return path
}
afterEach(() => { for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }) })

it('lists the subdirectories of one directory by name, and never a file', async () => {
  const root = temp()
  for (const name of ['beta', 'alpha', 'gamma']) mkdirSync(join(root, name))
  writeFileSync(join(root, 'notes.txt'), 'contents are never read')
  mkdirSync(join(root, 'alpha', 'nested'))
  // A link that leads to a directory is offered; one that dangles is not, so a stale link cannot break the listing.
  symlinkSync(join(root, 'beta'), join(root, 'linked'))
  symlinkSync(join(root, 'gone'), join(root, 'broken'))
  const listed = await browse(root)
  expect(listed).toEqual({ path: root, parent: dirname(root),
    entries: ['alpha', 'beta', 'gamma', 'linked'].map(name => ({ name, path: join(root, name) })) })
  expect(await browse(join(root, 'alpha'))).toEqual({ path: join(root, 'alpha'), parent: root,
    entries: [{ name: 'nested', path: join(root, 'alpha', 'nested') }] })
})

it('answers a directory it cannot list with its reason and the parent to step up to, instead of failing', async () => {
  const root = temp()
  const gone = join(root, 'gone')
  const missing = await browse(gone)
  expect(missing).toMatchObject({ path: gone, parent: root, entries: [] })
  expect(missing.problem).toContain('does not exist')
  expect(missing.truncated).toBeUndefined()
  const file = join(root, 'notes.txt')
  writeFileSync(file, '')
  expect((await browse(file)).problem).toContain('is not a directory')
})

it('answers a path that is not absolute without reading anything', async () => {
  expect(await browse('relative/dir', '/srv')).toEqual({ path: 'relative/dir', parent: null, entries: [],
    problem: 'relative/dir is not an absolute path' })
})

it(`cuts a directory of more than ${BROWSE_LIMIT} subdirectories at the limit and says so`, async () => {
  const root = temp()
  const names = Array.from({ length: BROWSE_LIMIT + 3 }, (_, index) => `dir-${String(index).padStart(3, '0')}`)
  for (const name of names) mkdirSync(join(root, name))
  const cut = await browse(root)
  expect(cut.truncated).toBe(true)
  expect(cut.entries.map(entry => entry.name)).toEqual(names.slice(0, BROWSE_LIMIT))
  // At the limit itself nothing is left out, so a person is never told a complete list was cut.
  for (const name of names.slice(BROWSE_LIMIT)) rmdirSync(join(root, name))
  const whole = await browse(root)
  expect(whole.entries).toHaveLength(BROWSE_LIMIT)
  expect(whole.truncated).toBeUndefined()
})

it('starts from the configured root when no path is asked for, and from the home directory when there is none', async () => {
  const root = temp()
  mkdirSync(join(root, 'only'))
  const listed = { path: root, parent: dirname(root), entries: [{ name: 'only', path: join(root, 'only') }] }
  expect(await browse(undefined, root)).toEqual(listed)
  expect(await browse('   ', root)).toEqual(listed)
  expect(await browse(undefined, '')).toEqual({ path: homedir(), parent: dirname(homedir()), entries: expect.any(Array) })
})
