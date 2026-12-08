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
  dept: z.string().nullish(),
  department: z.string().nullish(),
  orgName: z.string().nullish(),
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
  if (person.dept) facts.push({ kind: 'dept', value: person.dept })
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
  return found.flatMap(person => {
    const ids = [person.openDingTalkId, person.userId].filter((id): id is string => !!id)
    const dept = person.dept || person.department || person.orgName || undefined
    return ids.length ? [{ source: SOURCE, name: person.name || person.nick || '', ids, ...dept ? { dept } : {} }] : []
  })
}

/**
 * The robots this Source saw posting, recorded when it reads a group even if their message never became a Trigger.
 * @param ctx The DingTalk Source context, whose stored state holds the robots seen.
 * @returns One person per robot, named as the platform reported it, or by its ID when it reported no name.
 */
export function knownBots(ctx: Pick<SourceContext, 'state'>): KnownPerson[] {
  return Object.entries(ctx.state.get(KV.bots(SOURCE)) ?? {}).map(([id, name]) => ({ source: SOURCE, name, ids: [id] }))
}