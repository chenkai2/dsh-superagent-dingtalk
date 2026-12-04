/** The candidate IDs a Policy list offers: the senders recent Triggers name, the bots a Source recorded, and the Sources' directories. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { peopleView, RECENT_PEOPLE } from '../src/app/people.ts'
import type { Trigger } from '../src/core/index.ts'
import type { PersonCandidate, SourceKind } from '../src/sources/kind.ts'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-people-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const sender = (id: string, source = 'dingtalk', name = ''): Trigger => ({
  id: `trigger-${id}-${name}`, source, threads: [{ source, id: `${source}:cid/A` }], actor: { source, id }, human: true,
  at: '', text: '一条消息', meta: { senderName: name },
})
const candidate = (id: string, name: string, source = 'dingtalk'): PersonCandidate => ({ id, name, source })
type People = NonNullable<SourceKind['people']>
/** A registry of the given kinds, each installed and enabled unless the instance says otherwise. */
const registry = (people: Record<string, Partial<People>>,
  instances = [{ id: 'dingtalk', kind: 'dingtalk', installed: true, enabled: true }]) => ({
  instances: () => instances,
  kind: (id: string) => ({ people: people[id] }),
})
const HOST = { context: () => { throw new Error('no Source context is asked for here') } } as never
/** The view of one dingtalk list with the given candidates already recorded and directory. */
const view = (store: Store, people: Partial<People>, query: string, source?: string) =>
  peopleView({ store, sources: registry({ dingtalk: people }) as never, host: HOST, query, ...source ? { source } : {} })

it('lists a sender once however many messages they sent, and the one heard from last first', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  store.triggers.save({ ...sender('u2', 'dingtalk', '李雷'), at: '2026-12-01T02:00:00.000Z' })
  // The same person again, and the newest message: they belong at the top, not twice.
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T03:00:00.000Z', id: 'trigger-u1-third' })
  expect(await view(store, {}, '')).toEqual({ items: [candidate('u1', '陈凯'), candidate('u2', '李雷')] })
  // Another Source's sender is a different ID that only means something there.
  store.triggers.save({ ...sender('ou_1', 'feishu', 'Alice'), at: '2026-12-01T04:00:00.000Z' })
  expect(await view(store, {}, '')).toEqual({ items: [candidate('ou_1', 'Alice', 'feishu'), candidate('u1', '陈凯'),
    candidate('u2', '李雷')] })
  // A list that belongs to one Source names nobody else.
  expect(await view(store, {}, '', 'dingtalk')).toEqual({ items: [candidate('u1', '陈凯'), candidate('u2', '李雷')] })
  store.close()
})

it('keeps the name a sender last gave when a later message carries none, and stops at the limit', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  store.triggers.save({ ...sender('u1', 'dingtalk', ''), at: '2026-12-01T02:00:00.000Z', id: 'trigger-u1-quiet' })
  for (let index = 0; index < RECENT_PEOPLE + 5; index += 1)
    store.triggers.save({ ...sender(`u${100 + index}`, 'dingtalk', `人${index}`), at: `2026-12-02T0${index}:00:00.000Z`,
      id: `trigger-extra-${index}` })
  const { items } = await view(store, {}, '')
  expect(items).toHaveLength(RECENT_PEOPLE)
  expect(items.every(item => item.name)).toBe(true)
  store.close()
})

it('answers the candidates it already has when no directory could be searched, and says so', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  // dws is missing, says the operator has not used it in a while, or answers too slowly: none of that hides what is already known.
  const failed = { search: async () => { throw new Error('dws exit code 1') } }
  expect(await view(store, failed, '李')).toEqual({ items: [candidate('u1', '陈凯')], contactSearch: 'unavailable' })
  // With no Source that can search at all nothing asked a directory, so the answer claims nothing about one.
  expect(await view(store, {}, '李')).toEqual({ items: [candidate('u1', '陈凯')] })
  store.close()
})

it('keeps a bots list to bots: no person of a recent message, no directory, and the robots it recorded', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  store.triggers.save({ ...sender('bot1', 'dingtalk', '发布机器人'), at: '2026-12-01T02:00:00.000Z', human: false })
  const people = { known: () => [candidate('bot2', '战报机器人')], search: async () => [candidate('u9', '查到的')] }
  const of = (kind: 'person' | 'bot', query = '') => peopleView({ store, sources: registry({ dingtalk: people }) as never,
    host: HOST, query, kind })
  // A person's ID on a bots list would take away the explicit request they are entitled to, so it is never offered there.
  expect(await of('bot')).toEqual({ items: [candidate('bot1', '发布机器人'), candidate('bot2', '战报机器人')] })
  expect(await of('person')).toEqual({ items: [candidate('u1', '陈凯')] })
  expect(await of('person', '陈')).toEqual({ items: [candidate('u1', '陈凯'), candidate('u9', '查到的')], contactSearch: 'ok' })
  // A directory names people, so a bots list neither searches one nor reports on the search it did not make.
  expect(await of('bot', '陈')).toEqual({ items: [candidate('bot1', '发布机器人'), candidate('bot2', '战报机器人')] })
  store.close()
})

it('adds a recorded bot and the directory\'s answers after the senders, once each, and reports the search as available', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  const people = {
    // A robot seen posting in a group before any of its messages became a Trigger.
    known: () => [candidate('bot1', '发布机器人'), candidate('u1', '陈凯')],
    search: async (_host: unknown, query: string) => [candidate('u1', '陈凯'), candidate('u9', `查到的${query}`)],
  }
  expect(await view(store, people, '李雷')).toEqual({ items: [candidate('u1', '陈凯'), candidate('bot1', '发布机器人'),
    candidate('u9', '查到的李雷')], contactSearch: 'ok' })
  // No typed name means nothing waited on a directory, so the answer says nothing about one.
  expect(await view(store, people, '   ')).toEqual({ items: [candidate('u1', '陈凯'), candidate('bot1', '发布机器人')] })
  store.close()
})

it('asks only the Sources that are installed and enabled, and only the one a list belongs to', async () => {
  const instances = [{ id: 'dingtalk', kind: 'dingtalk', installed: true, enabled: true },
    { id: 'github', kind: 'github', installed: true, enabled: true },
    { id: 'feishu', kind: 'feishu', installed: true, enabled: false },
    { id: 'gone', kind: 'gone', installed: false, enabled: true }]
  const seen: string[] = []
  const asking = { search: async (_host: unknown, query: string) => { seen.push(query); return [] } }
  for (const source of ['dingtalk', 'feishu', undefined])
    await peopleView({ store: { read: { recentSenders: () => [] } } as never,
      sources: registry({ dingtalk: asking, github: asking, feishu: asking, gone: asking }, instances) as never, host: HOST,
      query: '李', ...source ? { source } : {} })
  // The disabled Feishu Source and the kind that is not installed never answer; the unqualified list asks both running ones.
  expect(seen).toEqual(['李', '李', '李'])
})