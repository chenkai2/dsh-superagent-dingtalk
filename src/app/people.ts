/** The candidate IDs a Policy list offers instead of asking a person to copy one: the senders recent Triggers name, and the Sources' directories. */
import type { SourceHost } from '../sources/host.ts'
import type { PersonCandidate } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Store } from './store.ts'

/** How many recent senders a list offers: enough for a group's regulars, and short enough to read without scrolling. */
export const RECENT_PEOPLE = 20
/** Deadline of one directory search. Past it the senders already recorded still answer, so typing a name never blocks the form. */
export const PEOPLE_SEARCH_MS = 5_000

/** One Source's directory, asked by name; it rejects with the reason it could not answer. */
export type DirectorySearch = (query: string, signal: AbortSignal) => Promise<PersonCandidate[]>

/** The candidates a Policy list can offer, and whether every Source that could search a directory did. */
export interface PeopleView {
  items: PersonCandidate[]
  /** Absent when nothing was searched because no name was typed; `unavailable` when a Source's directory could not answer. */
  contactSearch?: 'ok' | 'unavailable'
}

/**
 * The directory searches of every installed Source that has one and is enabled.
 * @param sources The Source registry, which decides whether a kind is running.
 * @param host The Source host, whose `context` gives each kind its commands and configuration.
 * @param only The one kind to ask, when a list belongs to a single Source.
 * @returns One search per such Source, in registry order.
 */
export function directorySearches(sources: SourceRegistry, host: SourceHost, only?: string): DirectorySearch[] {
  return sources.instances().flatMap(instance => {
    const search = instance.installed && instance.enabled && (!only || instance.id === only)
      ? sources.kind(instance.kind)?.people?.search : undefined
    return search ? [(query: string, signal: AbortSignal) => search(host, query, signal)] : []
  })
}

/**
 * The candidates of a Policy list: every sender the recent Triggers name, most recent first, followed by what the
 * directories answer for `query`. A failed search leaves those senders in the answer, so the list stays usable offline.
 * @param input The store to read senders from, the directory searches to run, the name the operator typed, and the one
 * Source whose senders belong on the list.
 * @returns The candidates, and whether every search the query asked for answered.
 */
export async function peopleView(input: { store: Pick<Store, 'read'>; searches: readonly DirectorySearch[];
  query: string; source?: string }): Promise<PeopleView> {
  const recent = input.store.read.recentSenders(RECENT_PEOPLE, input.source)
  const query = input.query.trim()
  if (!query) return { items: recent }
  // One deadline covers every directory, so a slow one costs the answer its waiting time once rather than once per Source.
  const signal = AbortSignal.timeout(PEOPLE_SEARCH_MS)
  const answers = await Promise.allSettled(input.searches.map(search => search(query, signal)))
  const found = answers.flatMap(answer => answer.status === 'fulfilled' ? answer.value : [])
  return { items: distinct([recent, found]), contactSearch: answers.length > 0 && answers.every(answer => answer.status === 'fulfilled')
    ? 'ok' : 'unavailable' }
}

/** The senders first, then each directory answer the list does not already hold, an ID being meaningful only within its Source. */
function distinct(groups: readonly PersonCandidate[][]): PersonCandidate[] {
  const seen = new Set<string>()
  return groups.flat().filter(candidate => {
    const key = `${candidate.source}:${candidate.id}`
    if (!candidate.id || seen.has(key)) return false
    seen.add(key)
    return true
  })
}
