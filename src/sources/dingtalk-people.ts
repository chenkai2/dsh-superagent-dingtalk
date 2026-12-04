/** Looks a name up in the DingTalk directory through the operator's desktop `dws`, so a Policy list needs no typed staff ID. */
import { z } from 'zod'
import { validItems } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { dwsOf, type DingtalkConfig } from './dingtalk-config.ts'
import type { SourceContext } from './host.ts'
import type { PersonCandidate } from './kind.ts'

export const SOURCE = 'dingtalk'
/** What a contact search prints; `result` holds the people found, and a rejected search is the caller's failure to report. */
const ContactsSchema = z.looseObject({ result: z.array(z.unknown()).default([]) })
/**
 * One entry of that result. `userId` is the staff ID the platform matches a message's sender against and
 * `openDingTalkId` the one a message read as the operator reports; either names a person a Policy entry can hold.
 */
const PersonSchema = z.looseObject({
  userId: z.string().nullish(),
  openDingTalkId: z.string().nullish(),
  name: z.string().nullish(),
  nick: z.string().nullish(),
})

/**
 * Searches the operator's DingTalk directory by name.
 * @param ctx The DingTalk Source context, whose command runner performs the search.
 * @param query The name, or part of one, to look up.
 * @param signal Stops the search, and with it the subprocess, when the panel's deadline passes.
 * @returns The people found, the staff ID preferred over the open ID; a person the directory reports without an ID is left out.
 * @throws when the Source does not read through `dws`, or when the command fails.
 */
export async function searchContacts(ctx: Pick<SourceContext, 'commands' | 'config'>, query: string,
  signal?: AbortSignal): Promise<PersonCandidate[]> {
  const config = ctx.config<DingtalkConfig>(SOURCE)
  if (!config || config.dwsEnabled === false) throw new Error('This Source does not read through dws')
  const output = await ctx.commands.withSignal(signal).run(dwsOf(config).cli,
    ['contact', 'search', '--query', query, '-f', 'json'])
  const found = validItems(PersonSchema, ContactsSchema.parse(JSON.parse(output)).result)
  return found.flatMap(person => {
    const id = person.userId || person.openDingTalkId || ''
    return id ? [{ id, name: person.name || person.nick || '', source: SOURCE }] : []
  })
}
/**
 * The robots this Source saw posting, recorded when it reads a group even if their message never became a Trigger.
 * @param ctx The DingTalk Source context, whose stored state holds the robots seen.
 * @returns One candidate per robot, named as the platform reported it, or by its ID when it reported no name.
 */
export function knownBots(ctx: Pick<SourceContext, 'state'>): PersonCandidate[] {
  return Object.entries(ctx.state.get(KV.bots(SOURCE)) ?? {}).map(([id, name]) => ({ id, name, source: SOURCE }))
}
