/** The candidate IDs a Policy list offers instead of asking a person to copy one: what the Sources already recorded, and their directories. */
import type { SourceHost } from '../sources/host.ts'
import type { PersonCandidate } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Store } from './store.ts'

/** How many recent senders a list offers: enough for a group's regulars, and short enough to read without scrolling. */
export const RECENT_PEOPLE = 20
/** Deadline of one directory search. Past it the candidates already recorded still answer, so a typed name never blocks the form. */
export const PEOPLE_SEARCH_MS = 5_000

/** The candidates a Policy list can offer, and whether every Source that could search a directory did. */
export interface PeopleView {
  items: PersonCandidate[]
  /** Absent when nothing was searched because no name was typed; `unavailable` when a Source's directory could not answer. */
  contactSearch?: 'ok' | 'unavailable'
}

/**
 * The candidates of a Policy list: the senders the recent Triggers name, most recent first, then the bots each Source
 * recorded before any of their messages became a Trigger, then what the Sources' directories answer for `query`. A
 * failed search leaves everything already known in the answer, so the list stays usable without the platform.
 * @param input The store and registry to read from, the Source host whose `context` gives each kind its commands, the
 * name the operator typed, the one Source whose candidates belong on the list, and whether it lists people or bots.
 * @returns The candidates, and whether every search the query asked for answered.
 */
export async function peopleView(input: { store: Pick<Store, 'read'>; sources: SourceRegistry; host: SourceHost;
  query: string; source?: string; kind?: 'person' | 'bot' }): Promise<PeopleView> {
  const running = input.sources.instances().filter(instance => instance.installed && instance.enabled
    && (!input.source || instance.id === input.source))
  const kindOf = (id: string) => input.sources.kind(id)?.people
  // A bot list takes only what was recorded as a bot, and a directory names people, so only a people list asks one.
  const recorded = input.kind === 'person' ? [] : running.flatMap(instance => kindOf(instance.kind)?.known?.(input.host) ?? [])
  const recent = input.store.read.recentSenders(RECENT_PEOPLE, input.source, input.kind)
  const query = input.query.trim()
  const searchers = input.kind === 'bot' ? [] : running.flatMap(instance => {
    const search = kindOf(instance.kind)?.search
    return search ? [(typed: string, signal: AbortSignal) => search(input.host, typed, signal)] : []
  })
  // Nothing was asked of a directory, so the answer says nothing about one.
  if (!query || !searchers.length) return { items: appended(recent, recorded) }
  // One deadline covers every directory, so a slow one costs the answer its waiting time once rather than once per Source.
  const signal = AbortSignal.timeout(PEOPLE_SEARCH_MS)
  const answers = await Promise.allSettled(searchers.map(search => search(query, signal)))
  const found = answers.flatMap(answer => answer.status === 'fulfilled' ? answer.value : [])
  return { items: appended(recent, recorded, found),
    contactSearch: answers.every(answer => answer.status === 'fulfilled') ? 'ok' : 'unavailable' }
}

/** An ID means something only within its Source, so it is the pair that decides whether a candidate is already listed. */
const identifier = (candidate: PersonCandidate): string => `${candidate.source}:${candidate.id}`
/**
 * The list first, then each later group's entries it does not already hold. The recent senders are already one entry per
 * sender, because that query's limit counts senders; a directory or a recorded bot may repeat one, so it is merged here.
 */
function appended(list: PersonCandidate[], ...groups: readonly PersonCandidate[][]): PersonCandidate[] {
  const seen = new Set(list.map(identifier))
  const items = [...list]
  for (const candidate of groups.flat()) {
    const id = identifier(candidate)
    if (!candidate.id || seen.has(id)) continue
    seen.add(id)
    items.push(candidate)
  }
  return items
}
