/** Looks a name up in the DingTalk directory, and names the IDs a Policy list can save, so none has to be typed. */
import { z } from 'zod'
import { validItems } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { dwsOf, type DingtalkConfig } from './dingtalk-config.ts'
import type { SourceContext } from './host.ts'
import type { KnownPerson, PersonCandidate, PersonIdForm } from './kind.ts'

export const SOURCE = 'dingtalk'
/** What a contact search prints; `result` holds the people found, and a rejected search is the caller's failure to report. */
const ContactsSchema = z.looseObject({ result: z.array(z.unknown()).default([]) })
/**
 * One entry of that result. `userId` is the staff ID the platform matches a message's sender against and
 * `openDingTalkId` the one a message read as the operator reports; a department is reported by other queries, so it is
 * read as optional and simply shown when this one carries it.
 */
const PersonSchema = z.looseObject({
  userId: z.string().nullish(),
  openDingTalkId: z.string().nullish(),
  name: z.string().nullish(),
  nick: z.string().nullish(),
})
/** What `dws contact user get` prints for the IDs it found; an ID the directory does not hold is simply absent. */
const DirectorySchema = z.looseObject({ result: z.array(z.unknown()).default([]) })
/** One record of that answer, whose `jobNumber` and `orgUserId` are the staff ID a search result also carries. */
const RecordSchema = z.looseObject({
  orgEmployeeModel: z.looseObject({
    jobNumber: z.string().nullish(),
    orgUserId: z.string().nullish(),
    depts: z.array(z.looseObject({ deptName: z.string().nullish(), deptPathName: z.string().nullish() })).default([]),
  }).nullish(),
})
/** How a member's ID is written, from its shape: the encrypted form only ever comes from a message. */
const SEALED = '$:'
/** Forms in the order a save prefers them: the open ID a history read reports, then the staff ID, then the encrypted form. */
const PRIORITY: readonly PersonIdForm[] = ['openDingTalkId', 'staffId', 'sealed']
/** The tail a long ID is written by, which is enough to tell two people of one name apart. */
const SHOWN_TAIL = 5

/**
 * Which form a member ID is in, from its own shape. Ids are opaque, so the shape is all that says which is which: a
 * message read through Stream reports the encrypted `$:LWCP_v1:$…` form along with the staff ID, and a history read
 * reports the open ID, while both report the staff ID as digits.
 * @param id The ID as one transport or the directory reported it.
 * @returns Its form, counted as an open ID when it is neither encrypted nor numeric.
 */
export function idForm(id: string): PersonIdForm {
  if (id.startsWith(SEALED)) return 'sealed'
  return /^\d+$/.test(id) ? 'staffId' : 'openDingTalkId'
}

/**
 * Names one person for a Policy list, and chooses the ID to save.
 *
 * The same member arrives under several forms — an encrypted `$:LWCP_v1:$…` from Stream, a staff ID from either
 * transport, an open ID from a history read — and only a plain form matches a later message, so the first plain form
 * wins and the encrypted one is saved only when nothing plainer was ever reported.
 * @param person Every ID this Source reported for them, merged, with the name and department it showed.
 * @returns The candidate line: the preferred ID, its form, what a list writes of it, and the facts that separate them.
 */
export function describePerson(person: KnownPerson): PersonCandidate {
  const ids = [...new Set(person.ids.filter(Boolean))]
  const form = PRIORITY.find(candidate => ids.some(id => idForm(id) === candidate)) ?? 'sealed'
  const id = ids.find(item => idForm(item) === form) ?? ''
  const staffId = ids.find(item => idForm(item) === 'staffId')
  const facts: PersonCandidate['facts'] = []
  // The staff ID beside a different primary ID is the cheapest way to tell two people of one name apart.
  if (staffId && staffId !== id) facts.push({ kind: 'staffId', value: staffId })
  if (person.dept) facts.push({ kind: 'dept', value: person.dept, ...person.deptPath ? { hint: person.deptPath } : {} })
  return { id, name: person.name, source: SOURCE, form, shown: shownId(id, form), facts }
}

/** The staff ID whole, because it is short and is read as a number; a long opaque ID by its tail. */
function shownId(id: string, form: PersonIdForm): string {
  return form === 'staffId' || id.length <= SHOWN_TAIL * 2 ? id : `…${id.slice(-SHOWN_TAIL)}`
}

/**
 * Searches the operator's DingTalk directory by name.
 * @param ctx The DingTalk Source context, whose command runner performs the search.
 * @param query The name, or part of one, to look up.
 * @param signal Stops the search, and with it the subprocess, when the panel's deadline passes.
 * @returns The people found, each naming every ID this one result carried, so both forms stay one person.
 * @throws when the Source does not read through `dws`, or when the command fails.
 */
export async function searchContacts(ctx: Pick<SourceContext, 'commands' | 'config'>, query: string,
  signal?: AbortSignal): Promise<KnownPerson[]> {
  const config = ctx.config<DingtalkConfig>(SOURCE)
  if (!config || config.dwsEnabled === false) throw new Error('This Source does not read through dws')
  const output = await ctx.commands.withSignal(signal).run(dwsOf(config).cli,
    ['contact', 'search', '--query', query, '-f', 'json'])
  const found = validItems(PersonSchema, ContactsSchema.parse(JSON.parse(output)).result)
  return contactsOf(output)
}

/**
 * Reads the people a `contact search` answer names, each with every ID that one result carried.
 * @param output The command's JSON.
 * @returns One person per entry the answer holds IDs for; an entry without one cannot be put on a list.
 */
function contactsOf(output: string): KnownPerson[] {
  return validItems(PersonSchema, ContactsSchema.parse(JSON.parse(output)).result).flatMap(person => {
    const ids = [person.openDingTalkId, person.userId].filter((id): id is string => !!id)
    return ids.length ? [{ source: SOURCE, name: person.name || person.nick || '', ids }] : []
  })
}

/**
 * Adds what only the DingTalk directory can say about the people a Policy list already holds.
 *
 * Those people come mostly from messages, which report an open ID or an encrypted form and carry neither a staff ID nor
 * a department. Two reads answer that, and a `dws` call costs seconds, so they run together rather than one after the
 * other: one batched `contact user get --ids` for the staff IDs already known, and one `contact search` by the name of a
 * person who has none, which is how an open ID finds the staff ID behind it. What that search resolves is kept, so the
 * next request already has it and asks `user get` for its department instead of looking the name up again.
 * @param ctx The DingTalk Source context, whose command runner performs the reads and whose state keeps what they resolved.
 * @param people The people the list is about to show, in its order.
 * @param signal Stops the reads, and with them the subprocesses, when the list's deadline passes.
 * @returns The same people in the same order, with the staff IDs and departments the directory named.
 */
export async function enrichPeople(ctx: Pick<SourceContext, 'commands' | 'config' | 'state'>, people: readonly KnownPerson[],
  signal?: AbortSignal): Promise<KnownPerson[]> {
  const config = ctx.config<DingtalkConfig>(SOURCE)
  if (!config || config.dwsEnabled === false) return [...people]
  const cache = ctx.state.get(KV.people(SOURCE)) ?? {}
  const carried = people.map(person => {
    const staffId = person.ids.map(id => cache[id]).find(id => id !== undefined)
    return staffId && !hasStaffId(person) ? withId(person, staffId) : person
  })
  const staff = [...new Set(carried.flatMap(person => person.ids.filter(id => idForm(id) === 'staffId')))]
  // A person is looked up by the name a message carried, so one without a name or with a staff ID already has an answer.
  const names = [...new Set(carried.filter(person => !hasStaffId(person)).map(person => person.name.trim()).filter(Boolean))]
    .slice(0, NAME_LOOKUPS)
  const [departments, resolved] = await Promise.all([
    readDepartments(ctx, config, staff, signal),
    readStaffIds(ctx, config, names, signal),
  ])
  if (resolved.size) ctx.state.set(KV.people(SOURCE), { ...cache, ...Object.fromEntries(resolved) })
  return carried.map(person => {
    const staffId = person.ids.map(id => resolved.get(id)).find(id => id !== undefined)
    const extended = staffId ? withId(person, staffId) : person
    const record = extended.ids.map(id => departments.get(id)).find(record => record !== undefined)
    return record ? { ...extended, ...record } : extended
  })
}

/**
 * How many names one request looks up.
 *
 * A `contact search` costs most of the list's five seconds, and it runs beside the department lookup rather than before
 * it, because two `dws` calls one after the other do not fit. One name per request is what that leaves, and the answer is
 * cached, so the next request spends its one call on the next person instead of on the same one again.
 */
export const NAME_LOOKUPS = 1
/** Whether one of these IDs is a staff ID, which is what the directory indexes a person by. */
const hasStaffId = (person: KnownPerson): boolean => person.ids.some(id => idForm(id) === 'staffId')
/** The same person carrying one more ID, and by it the department the directory can then name. */
const withId = (person: KnownPerson, id: string): KnownPerson => ({ ...person, ids: [...person.ids, id] })

/**
 * Reads the staff IDs behind the open IDs of the people who have none.
 * @param ctx The DingTalk Source context, whose command runner performs the searches.
 * @param config The Source configuration, which names the CLI.
 * @param names The names to look up, already bounded by {@link NAME_LOOKUPS}.
 * @param signal Stops the searches when the list's deadline passes.
 * @returns The staff ID of each open ID a search named, and nothing for the rest.
 */
async function readStaffIds(ctx: Pick<SourceContext, 'commands'>, config: DingtalkConfig, names: readonly string[],
  signal?: AbortSignal): Promise<Map<string, string>> {
  const resolved = new Map<string, string>()
  if (!names.length) return resolved
  const answers = await Promise.allSettled(names.map(name => ctx.commands.withSignal(signal).run(dwsOf(config).cli,
    ['contact', 'search', '--query', name, '-f', 'json'])))
  // A name may answer for several people, so each ID is matched to the open ID it was reported under, never to a position.
  for (const answer of answers) {
    if (answer.status !== 'fulfilled') continue
    let found: KnownPerson[]
    try { found = contactsOf(answer.value) } catch { continue /* One unreadable answer is not the whole lookup. */ }
    for (const person of found) {
      const staffId = person.ids.find(id => idForm(id) === 'staffId')
      const openId = person.ids.find(id => idForm(id) === 'openDingTalkId')
      if (staffId && openId) resolved.set(openId, staffId)
    }
  }
  return resolved
}

/**
 * Reads the department of the staff IDs a list already has.
 * @param ctx The DingTalk Source context, whose command runner performs the lookup.
 * @param config The Source configuration, which names the CLI.
 * @param staff The staff IDs to ask about, empty when nobody is known by one yet.
 * @param signal Stops the lookup with the list's own deadline, so a slow directory costs no more than the list did.
 * @returns The department of each record that named one; a failed lookup is no department, never a failed list.
 */
async function readDepartments(ctx: Pick<SourceContext, 'commands'>, config: DingtalkConfig, staff: readonly string[],
  signal?: AbortSignal): Promise<Map<string, { dept?: string; deptPath?: string }>> {
  if (!staff.length) return new Map()
  try {
    const output = await ctx.commands.withSignal(signal).run(dwsOf(config).cli,
      ['contact', 'user', 'get', '--ids', staff.join(','), '-f', 'json'])
    return departmentsById(DirectorySchema.parse(JSON.parse(output)).result)
  } catch {
    // A thinner row is not a failed one: the IDs the operator came for are already known, and a department is extra.
    return new Map()
  }
}

/**
 * Files each directory record under the staff ID it names.
 * @param records The answer of `contact user get`, one record per ID the directory holds.
 * @returns The department of each, short name and organization path, keyed by staff ID.
 */
function departmentsById(records: readonly unknown[]): Map<string, { dept?: string; deptPath?: string }> {
  const result = new Map<string, { dept?: string; deptPath?: string }>()
  for (const record of validItems(RecordSchema, records)) {
    const model = record.orgEmployeeModel
    const staffId = model?.jobNumber || model?.orgUserId
    if (!model || !staffId) continue
    const dept = model.depts.find(entry => entry.deptName)
    result.set(staffId, { ...dept?.deptName ? { dept: dept.deptName } : {}, ...dept?.deptPathName ? { deptPath: dept.deptPathName } : {} })
  }
  return result
}

/**
 * The robots this Source saw posting, recorded when it reads a group even if their message never became a Trigger.
 * @param ctx The DingTalk Source context, whose stored state holds the robots seen.
 * @returns One person per robot, named as the platform reported it, or by its ID when it reported no name.
 */
export function knownBots(ctx: Pick<SourceContext, 'state'>): KnownPerson[] {
  return Object.entries(ctx.state.get(KV.bots(SOURCE)) ?? {}).map(([id, name]) => ({ source: SOURCE, name, ids: [id] }))
}