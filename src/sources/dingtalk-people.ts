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
  const people = found.flatMap(person => {
    const ids = [person.openDingTalkId, person.userId].filter((id): id is string => !!id)
    return ids.length ? [{ source: SOURCE, name: person.name || person.nick || '', ids }] : []
  })
  return withDepartments(ctx, people, signal)
}

/**
 * Reads the departments a search could not name, for every person it found, in one lookup.
 *
 * A search result carries no department, and asking per person would put one subprocess between the form and every
 * candidate, so the staff IDs go into a single `contact user get --ids`, which answers only for the IDs it holds and in
 * its own order: each record is filed under the staff ID it names, never under the position it came in.
 * @param ctx The DingTalk Source context, which already ran the search.
 * @param people The people that search named, whose staff IDs are what the directory indexes them by.
 * @param signal Stops the lookup with the search's own deadline, so a slow directory costs no more than the search did.
 * @returns The same people, with the department of each record that named one; a failed lookup leaves them as they are.
 */
async function withDepartments(ctx: Pick<SourceContext, 'commands' | 'config'>, people: KnownPerson[],
  signal?: AbortSignal): Promise<KnownPerson[]> {
  const staff = [...new Set(people.flatMap(person => person.ids.filter(id => idForm(id) === 'staffId')))]
  const config = ctx.config<DingtalkConfig>(SOURCE)
  if (!staff.length || !config || config.dwsEnabled === false) return people
  let found: Map<string, { dept?: string; deptPath?: string }>
  try {
    const output = await ctx.commands.withSignal(signal).run(dwsOf(config).cli,
      ['contact', 'user', 'get', '--ids', staff.join(','), '-f', 'json'])
    found = departmentsById(DirectorySchema.parse(JSON.parse(output)).result)
  } catch {
    // A thinner row is not a failed one: the IDs the operator came for are already known, and a department is extra.
    return people
  }
  return people.map(person => {
    const record = person.ids.map(id => found.get(id)).find(record => record !== undefined)
    return record ? { ...person, ...record } : person
  })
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