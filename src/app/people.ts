/** The candidate IDs a Policy list offers instead of asking a person to copy one: what the Sources reported, merged into people. */
import type { SourceHost } from '../sources/host.ts'
import type { KnownPerson, PersonCandidate } from '../sources/kind.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Store } from './store.ts'

/** How many senders a list shows: enough for a group's regulars, and short enough to read without scrolling. */
export const RECENT_PEOPLE = 20
/** How many of the newest Triggers a list reads to find them, a scan because one person may hold many messages. */
export const RECENT_SENDERS_SCAN = 500
/** Deadline of one directory search. Past it the candidates already recorded still answer, so a typed name never blocks the form. */
export const PEOPLE_SEARCH_MS = 5_000

/** The candidates a Policy list can offer, and whether every Source that could search a directory did. */
export interface PeopleView {
  items: PersonCandidate[]
  /** Absent when nothing was searched because no name was typed; `unavailable` when a Source's directory could not answer. */
  contactSearch?: 'ok' | 'unavailable'
}

/** One person as the Sources reported them: whether a recent message names them, and whether a search asked for them. */
interface Reported { person: KnownPerson; recent: boolean; searched: boolean }

/**
 * The candidates of a Policy list: the senders the recent Triggers name, most recent first, then the people each Source
 * recorded before any of their messages became a Trigger, then what the Sources' directories answer for `query`. A
 * failed search leaves everything already reported in the answer, so the list stays usable without the platform.
 * @param input The store and registry to read from, the Source host whose `context` gives each kind its commands, the
 * name the operator typed, the one Source whose candidates belong on the list, and whether it lists people or bots.
 * @returns The candidates, and whether every search the query asked for answered.
 */
export async function peopleView(input: { store: Pick<Store, 'read'>; sources: SourceRegistry; host: SourceHost;
  query: string; source?: string; kind?: 'person' | 'bot' }): Promise<PeopleView> {
  const running = input.sources.instances().filter(instance => instance.installed && instance.enabled
    && (!input.source || instance.id === input.source))
  const people = (id: string) => input.sources.kind(id)?.people
  const reported: Reported[] = input.store.read.recentSenders(RECENT_SENDERS_SCAN, input.source, input.kind)
    .map(person => ({ person, recent: true, searched: false }))
  // A bot list takes only what was recorded as a bot, and a directory names people, so only a people list asks one.
  if (input.kind !== 'person') {
    for (const instance of running) for (const person of people(instance.kind)?.known?.(input.host) ?? [])
      reported.push({ person, recent: false, searched: false })
  }
  // One deadline covers everything a list asks the Sources, so a slow platform costs the answer its waiting time once.
  const signal = AbortSignal.timeout(PEOPLE_SEARCH_MS)
  const query = input.query.trim()
  const searchers = input.kind === 'bot' ? [] : running.flatMap(instance => {
    const search = people(instance.kind)?.search
    return search ? [(typed: string, signal: AbortSignal) => search(input.host, typed, signal)] : []
  })
  const answers = query && searchers.length ? await Promise.allSettled(searchers.map(search => search(query, signal))) : []
  for (const answer of answers) {
    if (answer.status !== 'fulfilled') continue
    for (const person of answer.value) reported.push({ person, recent: false, searched: true })
  }
  const chosen = kept(group(reported))
  // A search is a person asking the directory a question, so its answer carries departments; without one, a department
  // is only worth a platform read where two candidates would otherwise be written the same way.
  const shown = await enriched(input.sources, input.host, chosen, signal, Boolean(query && searchers.length))
  return { items: named(input.sources, shown),
    // Nothing was asked of a directory, so the answer says nothing about one.
    ...answers.length ? { contactSearch: answers.every(answer => answer.status === 'fulfilled') ? 'ok' as const
      : 'unavailable' as const } : {} }
}

/**
 * The people a list shows: the senders up to its budget, plus every person a directory or a record named, since those
 * are few and were asked for by name.
 * @param groups The people the reports were merged into, in the order they were first heard from.
 * @returns The people to show, in that order.
 */
function kept(groups: readonly Reported[]): KnownPerson[] {
  const people: KnownPerson[] = []
  let senders = 0
  for (const { person, recent, searched } of groups) {
    // A person a search asked for is listed even past the senders' budget, or typing a name would find nobody.
    if (recent && !searched && senders >= RECENT_PEOPLE) continue
    if (recent) senders += 1
    people.push(person)
  }
  return people
}

/**
 * Asks each Source what only it can say about the people it named, such as which department they are in. One call per
 * Source, however many people share it, and only for the people whose name cannot tell them apart — or for everyone,
 * when the operator asked the directory a question by name. A list nobody could confuse costs no reads at all.
 * @param sources The Source registry, which owns each kind's enrichment.
 * @param host The Source host, whose `context` gives a kind its commands.
 * @param people The people the list shows, in its order.
 * @param signal The list's deadline, which a Source stops its reads with.
 * @param everyone Whether to read for the whole list rather than for the names that collide.
 * @returns The same people in the same order, with whatever each Source could add.
 */
async function enriched(sources: SourceRegistry, host: SourceHost, people: readonly KnownPerson[],
  signal: AbortSignal, everyone: boolean): Promise<KnownPerson[]> {
  const wanted = everyone ? people.map((_, index) => index) : [...collided(people)]
  if (!wanted.length) return [...people]
  const bySource = new Map<string, number[]>()
  for (const index of wanted) {
    const source = people[index]!.source
    bySource.set(source, [...bySource.get(source) ?? [], index])
  }
  const updated = new Map<number, KnownPerson>()
  for (const [source, indices] of bySource) {
    const enrich = sources.kind(source)?.people?.enrich
    if (!enrich) continue
    const answer = await enrich(host, indices.map(index => people[index]!), signal)
    indices.forEach((index, position) => { const person = answer[position]; if (person) updated.set(index, person) })
  }
  return people.map((person, index) => updated.get(index) ?? person)
}

/** A name as a list compares it: what the platform wrote, without the spaces around it or the case it chose. */
const normalizedName = (name: string): string => name.trim().toLowerCase()
/**
 * The people a list writes the same way: two or more entries sharing a normalized name, which is the one case a
 * department is what separates them. An empty name is never one of them, because a list writes it as nothing at all.
 * @param people The people the list shows.
 * @returns The indexes of every person whose name another one shares; empty when no two of them do.
 */
function collided(people: readonly KnownPerson[]): Set<number> {
  const byName = new Map<string, number[]>()
  people.forEach((person, index) => {
    const name = normalizedName(person.name)
    if (name) byName.set(name, [...byName.get(name) ?? [], index])
  })
  return new Set([...byName.values()].filter(indices => indices.length > 1).flat())
}

/**
 * Names the people a list shows through their own Source, which chooses the ID to save.
 * @param sources The Source registry, which describes each person in the vocabulary of their kind.
 * @param people The people the list shows, in its order.
 * @returns One candidate per person, in that order; a person a Source cannot name is one a list cannot save.
 */
function named(sources: SourceRegistry, people: readonly KnownPerson[]): PersonCandidate[] {
  return people.flatMap(person => {
    // A kind that names nobody itself still has senders, so the list shows their ID as what it is.
    const candidate = (sources.kind(person.source)?.people?.describe ?? unnamed)(person)
    // A person with no ID cannot be saved on a list, whatever a Source's report claimed.
    return candidate.id ? [candidate] : []
  })
}

/**
 * Groups reports into people: every ID a report carries belongs to one person, so a report joins the person an earlier
 * one already named by any of its IDs. That is the only way the encrypted and the plain form of one person meet, since
 * each arrives in a different message. A group keeps the newest non-empty name and the first department reported.
 * @param reported Every report, newest first.
 * @returns One group per person, in the order the first report of them appeared, each flagged when a Trigger named them.
 */
function group(reported: readonly Reported[]): Reported[] {
  const parent = reported.map((_, index) => index)
  const find = (index: number): number => parent[index] === index ? index : (parent[index] = find(parent[index]!))
  const union = (a: number, b: number): void => {
    const left = find(a), right = find(b)
    // The earliest report stays the root, which keeps the list in the order a person was first heard from.
    if (left !== right) parent[Math.max(left, right)] = Math.min(left, right)
  }
  const known = new Map<string, number>()
  reported.forEach(({ person }, index) => {
    for (const id of person.ids) {
      const key = `${person.source}:${id}`
      const earlier = known.get(key)
      if (earlier === undefined) known.set(key, index)
      else union(index, earlier)
    }
  })
  const groups = new Map<number, Reported>()
  reported.forEach(({ person, recent, searched }, index) => {
    const root = find(index)
    const group = groups.get(root)
    if (!group) { groups.set(root, { person: { ...person, ids: [...person.ids] }, recent, searched }); return }
    group.person.ids.push(...person.ids)
    if (!group.person.name) group.person.name = person.name
    if (!group.person.dept) group.person.dept = person.dept
    if (!group.person.deptPath) group.person.deptPath = person.deptPath
    group.recent ||= recent
    group.searched ||= searched
  })
  return [...groups.values()].map(item => ({ ...item, person: { ...item.person, ids: [...new Set(item.person.ids)] } }))
}

/**
 * Names a person whose Source says nothing about how its IDs are written: the first ID it reported, written whole.
 * @param person The IDs and name one Source reported.
 * @returns The candidate line, its form left as a plain ID.
 */
function unnamed(person: KnownPerson): PersonCandidate {
  const id = person.ids[0] ?? ''
  return { id, name: person.name, source: person.source, form: 'id', shown: id, facts: [] }
}
