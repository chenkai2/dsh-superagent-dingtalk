/** The candidate IDs a Policy list offers: what the Sources reported, merged into one line per person. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { peopleView, RECENT_PEOPLE } from '../src/app/people.ts'
import type { Trigger } from '../src/core/index.ts'
import { describePerson } from '../src/sources/dingtalk-people.ts'
import type { KnownPerson, PersonCandidate, SourceKind } from '../src/sources/kind.ts'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-people-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

/** The ciphertext form Stream reports, which no later message matches. */
const SEALED = '$:LWCP_v1:$DTfPimNSWhwVJ9fvWaJrnXzcv8PiUJ5s'
/** An open ID a history read or the directory reports. */
const OPEN = 'DXiPwg5VWNUWUkiPlvHiPRo7IPYba66YLhmt'
const OPEN2 = 'DXiPwg5VWNUWUkiPlvHiPRo7IGR0NSiieaul0'
const OPEN3 = 'DXiPwg5VWNUWXykVh9n5BuobgpokqP4lcS'
const OPEN4 = 'DXiPwg5VWNUWXEkqzy7NQ8B8c4904oGpV7'
type Sender = { name?: string; aliases?: string[]; at?: string; human?: boolean; source?: string }
const sender = (id: string, { name = '', aliases = [], at = '2026-12-01T01:00:00.000Z', human = true, source = 'dingtalk' }: Sender = {}):
Trigger => ({
  id: `trigger-${id}-${at}`, source, threads: [{ source, id: `${source}:cid/A` }], actor: { source, id }, human, at, text: '一条消息',
  meta: { senderName: name, actorIds: [id, ...aliases] },
})
const person = (ids: string[], name = '', extra: Partial<KnownPerson> = {}): KnownPerson =>
  ({ source: 'dingtalk', name, ids, ...extra })
const candidate = (fields: Partial<PersonCandidate> & Pick<PersonCandidate, 'id'>): PersonCandidate =>
  ({ name: '', source: 'dingtalk', form: 'openDingTalkId', shown: '', facts: [], ...fields })
type People = NonNullable<SourceKind['people']>
/** A registry of the given kinds, each installed and enabled unless the instance says otherwise. */
const registry = (people: Record<string, Partial<People>>,
  instances = [{ id: 'dingtalk', kind: 'dingtalk', installed: true, enabled: true }]) => ({
  instances: () => instances,
  kind: (id: string) => ({ people: people[id] }),
})
/** The DingTalk kind's own naming, which is what every DingTalk candidate below is written by. */
const DINGTALK: Partial<People> = { describe: describePerson }
const HOST = { context: () => { throw new Error('no Source context is asked for here') } } as never
const view = (store: Store, people: Partial<People>, query: string,
  more: { source?: string; kind?: 'person' | 'bot' } = {}) =>
  peopleView({ store, sources: registry({ dingtalk: people }) as never, host: HOST, query, ...more })
const names = (items: PersonCandidate[]) => items.map(item => item.name)

it('lists a sender once however many messages they sent, and the one heard from last first', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender('u1', { name: '陈凯', at: '2026-12-01T01:00:00.000Z' }))
  store.triggers.save(sender('u2', { name: '李雷', at: '2026-12-01T02:00:00.000Z' }))
  // The same person again, and the newest message: they belong at the top, not twice.
  store.triggers.save(sender('u1', { name: '陈凯', at: '2026-12-01T03:00:00.000Z' }))
  expect(names((await view(store, DINGTALK, '')).items)).toEqual(['陈凯', '李雷'])
  // Another Source's sender is a different ID that only means something there.
  store.triggers.save(sender('ou_1', { name: 'Alice', at: '2026-12-01T04:00:00.000Z', source: 'feishu' }))
  expect(names((await view(store, DINGTALK, '')).items)).toEqual(['Alice', '陈凯', '李雷'])
  store.close()
})

it('merges the ciphertext and the plain form of one person into a single candidate that saves the plain one', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  // Stream reported them under the encrypted form and carried the staff ID; a history read reported their open ID.
  store.triggers.save(sender(SEALED, { name: '陈凯', aliases: ['11561'], at: '2026-12-01T05:00:00.000Z' }))
  store.triggers.save(sender(OPEN, { name: '陈凯', aliases: ['11561'], at: '2026-12-01T01:00:00.000Z' }))
  const { items } = await view(store, DINGTALK, '')
  expect(items).toEqual([candidate({ id: OPEN, name: '陈凯', form: 'openDingTalkId', shown: '…YLhmt',
    facts: [{ kind: 'staffId', value: '11561' }] })])
  store.close()
})

it('saves the staff ID when that is all there is, and the encrypted form only when nothing plainer was reported', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  // Stream carried a staff ID behind the encrypted form, so the staff ID is what a message will match.
  store.triggers.save(sender(SEALED, { name: '陈凯', aliases: ['11561'] }))
  expect((await view(store, DINGTALK, '')).items).toEqual([candidate({ id: '11561', name: '陈凯', form: 'staffId', shown: '11561' })])
  // A sender the platform reported only in the encrypted form has nothing plainer to save.
  store.triggers.save(sender('$:LWCP_v1:$AAAA', { name: '机器人', at: '2026-12-02T00:00:00.000Z' }))
  expect((await view(store, DINGTALK, '')).items[0]).toEqual(candidate({ id: '$:LWCP_v1:$AAAA', name: '机器人', form: 'sealed',
    shown: '…$AAAA' }))
  store.close()
})

it('keeps the name a sender last gave when a later message carries none, and stops at the limit', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender('u1', { name: '陈凯', at: '2026-12-01T01:00:00.000Z' }))
  store.triggers.save(sender('u1', { name: '', at: '2026-12-01T02:00:00.000Z' }))
  for (let index = 0; index < RECENT_PEOPLE + 5; index += 1)
    store.triggers.save(sender(`u${100 + index}`, { name: `人${index}`, at: `2026-12-02T0${index}:00:00.000Z` }))
  const { items } = await view(store, DINGTALK, '')
  expect(items).toHaveLength(RECENT_PEOPLE)
  expect(items.every(item => item.name)).toBe(true)
  store.close()
})

it('answers the candidates it already has when no directory could be searched, and says so', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender('u1', { name: '陈凯' }))
  // dws is missing, says the operator has not used it in a while, or answers too slowly: none of that hides what is already known.
  const failed = { ...DINGTALK, search: async () => { throw new Error('dws exit code 1') } }
  expect(await view(store, failed, '李')).toEqual({ items: [candidate({ id: 'u1', name: '陈凯', shown: 'u1' })],
    contactSearch: 'unavailable' })
  // With no Source that can search at all nothing asked a directory, so the answer claims nothing about one.
  expect(await view(store, DINGTALK, '李')).toEqual({ items: [candidate({ id: 'u1', name: '陈凯', shown: 'u1' })] })
  store.close()
})

it('adds a recorded bot and the directory\'s people after the senders, one line per person', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender('11561', { name: '陈凯' }))
  const people = {
    ...DINGTALK,
    // A robot seen posting in a group before any of its messages became a Trigger.
    known: () => [person(['99001'], '发布机器人')],
    // The directory names the same person the sender already is, under the open ID this time, plus someone new.
    search: async () => [person([OPEN, '11561'], '陈凯', { dept: '运营研发部', deptPath: '新浪集团-微博-运营研发部' }),
      person(['DXiOther', '231604'], '陈凯')],
  }
  const { items, contactSearch } = await view(store, people, '陈凯')
  expect(contactSearch).toBe('ok')
  // The sender and the directory's first hit are one person, so the open ID the directory knows wins over the staff ID.
  expect(items).toEqual([
    candidate({ id: OPEN, name: '陈凯', shown: '…YLhmt', facts: [{ kind: 'staffId', value: '11561' },
      { kind: 'dept', value: '运营研发部', hint: '新浪集团-微博-运营研发部' }] }),
    candidate({ id: '99001', name: '发布机器人', form: 'staffId', shown: '99001' }),
    candidate({ id: 'DXiOther', name: '陈凯', shown: 'DXiOther', facts: [{ kind: 'staffId', value: '231604' }] }),
  ])
  // No typed name means nothing waited on a directory, so the answer says nothing about one.
  expect((await view(store, people, '   ')).contactSearch).toBeUndefined()
  store.close()
})

it('reads a department only where two of the senders it shows share a name', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender(OPEN, { name: '陈凯', at: '2026-12-01T01:00:00.000Z' }))
  store.triggers.save(sender(OPEN2, { name: '陈凯', at: '2026-12-01T02:00:00.000Z' }))
  store.triggers.save(sender(OPEN3, { name: '齐圣福', at: '2026-12-01T03:00:00.000Z' }))
  let asked: KnownPerson[][] = []
  const people = { ...DINGTALK, enrich: async (_host: unknown, list: readonly KnownPerson[]) => {
    asked.push([...list])
    // Each person's own department, as the directory would answer with their own record.
    return list.map(person => ({ ...person, dept: person.ids[0] === OPEN ? '运营研发部' : '信息安全部' }))
  } }
  // No name was typed, so nothing was searched; the two 陈凯 cannot be told apart by their name, so they are read.
  const { items } = await view(store, people, '')
  expect(asked).toHaveLength(1)
  expect(asked[0]!.map(person => person.name)).toEqual(['陈凯', '陈凯'])
  // One lookup for both of them, each written with the department that is now the only thing telling them apart.
  expect(items.filter(item => item.name === '陈凯').map(item => item.facts)).toEqual([
    [{ kind: 'dept', value: '信息安全部' }], [{ kind: 'dept', value: '运营研发部' }]])
  expect(items.find(item => item.name === '齐圣福')?.facts).toEqual([])
  store.close()
})

it('leaves a collided name without a department when the directory does not name them, and keeps the row', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender(OPEN, { name: '陈凯', at: '2026-12-01T01:00:00.000Z' }))
  store.triggers.save(sender(OPEN2, { name: '陈凯', at: '2026-12-01T02:00:00.000Z' }))
  const people = { ...DINGTALK, enrich: async (_host: unknown, list: readonly KnownPerson[]) =>
    // The directory holds a record for one of them only.
    list.map(person => person.ids[0] === OPEN ? { ...person, dept: '运营研发部' } : person) }
  const { items } = await view(store, people, '')
  // Newest first, so the person with no record is the row above.
  expect(items.map(item => item.facts)).toEqual([[], [{ kind: 'dept', value: '运营研发部' }]])
  store.close()
})

it('reads nothing at all when no two candidates share a name, so a list of strangers stays instant', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  for (const [index, name] of ['陈凯', '齐圣福', '关顺天'].entries())
    store.triggers.save(sender([OPEN, OPEN2, OPEN3][index]!, { name, at: `2026-12-01T0${index}:00:00.000Z` }))
  let asked = 0
  const people = { ...DINGTALK, enrich: async (_host: unknown, list: readonly KnownPerson[]) => {
    asked += 1
    return [...list]
  } }
  const { items } = await view(store, people, '')
  expect(asked).toBe(0)
  expect(items.map(item => item.facts)).toEqual([[], [], []])
  store.close()
})

it('tells a name apart whatever case and spacing it was written with, and never collides two empty ones', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender(OPEN, { name: 'Alice', at: '2026-12-01T01:00:00.000Z' }))
  store.triggers.save(sender(OPEN2, { name: ' alice ', at: '2026-12-01T02:00:00.000Z' }))
  store.triggers.save(sender(OPEN3, { name: '', at: '2026-12-01T03:00:00.000Z' }))
  store.triggers.save(sender(OPEN4, { name: '', at: '2026-12-01T04:00:00.000Z' }))
  const asked: KnownPerson[][] = []
  const people = { ...DINGTALK, enrich: async (_host: unknown, list: readonly KnownPerson[]) => {
    asked.push([...list])
    return [...list]
  } }
  await view(store, people, '')
  // The two spellings of one name collide; the two nameless people do not.
  expect(asked.map(list => list.length)).toEqual([2])
  store.close()
})

it('lists a person with no facts when no Source can say anything more about them', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender(OPEN, { name: '齐圣福' }))
  // A Source that cannot read the directory answers with the people it was given, and the list stays usable.
  const people = { ...DINGTALK, enrich: async (_host: unknown, list: readonly KnownPerson[]) => [...list] }
  expect((await view(store, people, '')).items).toEqual([candidate({ id: OPEN, name: '齐圣福', shown: '…YLhmt' })])
  store.close()
})

it('leaves a searched list enriched whole, since a name the operator typed is a question for the directory', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender(OPEN, { name: '陈凯', at: '2026-12-01T01:00:00.000Z' }))
  const asked: KnownPerson[][] = []
  const people = { ...DINGTALK,
    search: async () => [person([OPEN2], '齐圣福')],
    enrich: async (_host: unknown, list: readonly KnownPerson[]) => { asked.push([...list]); return [...list] } }
  await view(store, people, '齐')
  // No two names collide here, yet both are read: the operator asked the directory about a name.
  expect(asked.map(list => list.map(entry => entry.name).sort())).toEqual([['陈凯', '齐圣福']])
  store.close()
})

it('keeps a bots list to bots: no person of a recent message, no directory, and the robots it recorded', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save(sender('u1', { name: '陈凯' }))
  store.triggers.save(sender('bot1', { name: '发布机器人', at: '2026-12-01T02:00:00.000Z', human: false }))
  const people = { ...DINGTALK, known: () => [person(['bot2'], '战报机器人')], search: async () => [person(['u9'], '查到的')] }
  const of = (kind: 'person' | 'bot', query = '') => view(store, people, query, { kind })
  // A person's ID on a bots list would take away the explicit request they are entitled to, so it is never offered there.
  expect(names((await of('bot')).items)).toEqual(['发布机器人', '战报机器人'])
  expect(names((await of('person')).items)).toEqual(['陈凯'])
  // A directory names people, so a bots list neither searches one nor reports on the search it did not make.
  expect(await of('bot', '陈')).toEqual({ items: [candidate({ id: 'bot1', name: '发布机器人', shown: 'bot1' }),
    candidate({ id: 'bot2', name: '战报机器人', shown: 'bot2' })] })
  store.close()
})

it('asks only the Sources that are installed and enabled, and only the one a list belongs to', async () => {
  const instances = [{ id: 'dingtalk', kind: 'dingtalk', installed: true, enabled: true },
    { id: 'github', kind: 'github', installed: true, enabled: true },
    { id: 'feishu', kind: 'feishu', installed: true, enabled: false },
    { id: 'gone', kind: 'gone', installed: false, enabled: true }]
  const seen: string[] = []
  const asking = { ...DINGTALK, search: async (_host: unknown, query: string) => { seen.push(query); return [] } }
  for (const source of ['dingtalk', 'feishu', undefined])
    await peopleView({ store: { read: { recentSenders: () => [] } } as never,
      sources: registry({ dingtalk: asking, github: asking, feishu: asking, gone: asking }, instances) as never, host: HOST,
      query: '李', ...source ? { source } : {} })
  // The disabled Feishu Source and the kind that is not installed never answer; the unqualified list asks both running ones.
  expect(seen).toEqual(['李', '李', '李'])
})
it('lists a person a search asked for even past the senders\' budget, so typing a name always finds what it matched', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  for (let index = 0; index < RECENT_PEOPLE + 5; index += 1)
    store.triggers.save(sender(`9${String(index).padStart(4, '0')}`, { name: `人${index}`,
      at: `2026-12-02T${String(index).padStart(2, '0')}:00:00.000Z` }))
  // The directory knows someone who also posts here, whose sender entry falls past the twenty a list shows by default.
  const people = { ...DINGTALK, search: async () => [person(['DXiLate', '90000'], '人0')] }
  // Without a search the oldest sender is not listed at all, which is what the budget is for.
  expect((await view(store, DINGTALK, '')).items.some(item => item.name === '人0')).toBe(false)
  const items = (await view(store, people, '人0')).items
  expect(items.find(item => item.name === '人0')).toEqual(candidate({ id: 'DXiLate', name: '人0', shown: 'DXiLate',
    facts: [{ kind: 'staffId', value: '90000' }] }))
  store.close()
})
