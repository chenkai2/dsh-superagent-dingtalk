/** Read-only directory browsing for the panel's folder picker: the subdirectories of one absolute path, never file contents. */
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'

/** Most subdirectories one browse lists; a directory with more says it was cut rather than looking complete. */
export const BROWSE_LIMIT = 200

/** One subdirectory a browse offers, named by the path a person would choose. */
export interface BrowseEntry { name: string; path: string }

/**
 * What one browse lists: the directory that was listed, its parent for stepping up, and that directory's subdirectories.
 * A path that cannot be listed keeps the path it was asked about and reports `problem` instead of failing the request, so
 * the picker can show the reason, and its parent is still there to step up out of a directory that has gone away.
 */
export interface BrowseView {
  /** The absolute directory that was listed, or the path as asked when it is not absolute. */
  path: string
  /** The parent directory, or `null` at a filesystem root. */
  parent: string | null
  entries: BrowseEntry[]
  /** True when the directory holds more than `BROWSE_LIMIT` subdirectories, whose remainder was left out. */
  truncated?: boolean
  /** Why this path could not be listed: it does not exist, is not a directory, or the process may not read it. */
  problem?: string
}
/** The directory a browse starts from: the path asked for, else the configured root, else the home directory. */
const startOf = (requested: string | undefined, fallback: string | undefined): string =>
  requested?.trim() || fallback?.trim() || homedir()
/** The parent above a directory, or `null` at a filesystem root, where the parent is the directory itself. */
const parentOf = (path: string): string | null => { const above = dirname(path); return above === path ? null : above }
/** Whether a symbolic link points at a directory; a dangling or unreadable link is not offered. */
async function linksToDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory() } catch { return false }
}
/** Why a directory could not be read, in words a person can act on rather than an errno alone. */
function problemOf(path: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT') return `${path} does not exist`
  if (code === 'ENOTDIR') return `${path} is not a directory`
  if (code === 'EACCES' || code === 'EPERM') return `${path} cannot be read: permission denied`
  return `${path} cannot be listed: ${error instanceof Error ? error.message : String(error)}`
}

/**
 * List the subdirectories of one directory, sorted by name. Files are never listed and never read, symbolic links that
 * lead to a directory are offered, and nothing is created or removed.
 * @param requested - The absolute directory to list; omitted, empty or whitespace only falls back to `fallback`.
 * @param fallback - The directory to start from when none is asked for, such as the configured work root.
 * @returns The listed directory, its parent, its subdirectories up to `BROWSE_LIMIT`, and the reason when it cannot be read.
 */
export async function browse(requested?: string, fallback?: string): Promise<BrowseView> {
  const wanted = startOf(requested, fallback)
  if (!isAbsolute(wanted)) return { path: wanted, parent: null, entries: [], problem: `${wanted} is not an absolute path` }
  const path = resolve(wanted), parent = parentOf(path)
  try {
    const dirents = await readdir(path, { withFileTypes: true })
    const entries: BrowseEntry[] = []
    for (const dirent of dirents) {
      if (!dirent.isDirectory() && !(dirent.isSymbolicLink() && await linksToDirectory(join(path, dirent.name)))) continue
      entries.push({ name: dirent.name, path: join(path, dirent.name) })
    }
    // By code unit rather than by locale: the first `BROWSE_LIMIT` entries must be the same list on every machine.
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
    return { path, parent, entries: entries.slice(0, BROWSE_LIMIT), ...entries.length > BROWSE_LIMIT ? { truncated: true } : {} }
  } catch (error) { return { path, parent, entries: [], problem: problemOf(path, error) } }
}
