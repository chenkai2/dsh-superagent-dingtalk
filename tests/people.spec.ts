/** The candidate IDs a Policy list offers: the senders recent Triggers name, deduplicated and newest first, and the Sources' directories. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { directorySearches, peopleView, RECENT_PEOPLE } from '../src/app/people.ts'
import type { Trigger } from '../src/core/index.ts'
import type { PersonCandidate } from '../src/sources/kind.ts'

let directory: string
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'orchestrator-people-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

const sender = (id: string, source = 'dingtalk', name = ''): Trigger => ({
  id: `trigger-${id}-${name}`, source, threads: [{ source, id: `${source}:cid/A` }], actor: { source, id }, human: true,
  at: '', text: '一条消息', meta: { senderName: name },
})
const candidate = (id: string, name: string, source = 'dingtalk'): PersonCandidate => ({ id, name, source })

it('lists a sender once however many messages they sent, and the one heard from last first', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  store.triggers.save({ ...sender('u2', 'dingtalk', '李雷'), at: '2026-12-01T02:00:00.000Z' })
  // The same person again, and the newest message: they belong at the top, not twice.
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T03:00:00.000Z', id: 'trigger-u1-third' })
  expect(await peopleView({ store, searches: [], query: '' })).toEqual({ items: [
    candidate('u1', '陈凯'), candidate('u2', '李雷')] })
  // Another Source's sender is a different ID that only means something there.
  store.triggers.save({ ...sender('ou_1', 'feishu', 'Alice'), at: '2026-12-01T04:00:00.000Z' })
  expect(await peopleView({ store, searches: [], query: '' })).toEqual({ items: [
    candidate('ou_1', 'Alice', 'feishu'), candidate('u1', '陈凯'), candidate('u2', '李雷')] })
  // A list that belongs to one Source names nobody else.
  expect(await peopleView({ store, searches: [], query: '', source: 'dingtalk' })).toEqual({ items: [
    candidate('u1', '陈凯'), candidate('u2', '李雷')] })
  store.close()
})

it('keeps the name a sender last gave when a later message carries none, and stops at the limit', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  store.triggers.save({ ...sender('u1', 'dingtalk', ''), at: '2026-12-01T02:00:00.000Z', id: 'trigger-u1-quiet' })
  for (let index = 0; index < RECENT_PEOPLE + 5; index += 1)
    store.triggers.save({ ...sender(`u${100 + index}`, 'dingtalk', `人${index}`), at: `2026-12-02T0${index}:00:00.000Z`,
      id: `trigger-extra-${index}` })
  const { items } = await peopleView({ store, searches: [], query: '' })
  expect(items).toHaveLength(RECENT_PEOPLE)
  expect(items.every(item => item.name)).toBe(true)
  store.close()
})

it('answers the recent senders alone when no directory could be searched, and says so', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  // dws is missing, says the operator has not used it in a while, or answers too slowly: none of that hides what already arrived.
  const answer = await peopleView({ store, searches: [async () => { throw new Error('dws exit code 1') }], query: '李' })
  expect(answer).toEqual({ items: [candidate('u1', '陈凯')], contactSearch: 'unavailable' })
  // With no Source that can search at all, there is nothing to call available either.
  expect(await peopleView({ store, searches: [], query: '李' })).toEqual({ items: [candidate('u1', '陈凯')],
    contactSearch: 'unavailable' })
  store.close()
})

it('adds the directory\'s answers after the senders, once each, and reports the search as available', async () => {
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.triggers.save({ ...sender('u1', 'dingtalk', '陈凯'), at: '2026-12-01T01:00:00.000Z' })
  const searches = [async (query: string) => [candidate('u1', '陈凯'), candidate('u9', `查到的${query}`)]]
  expect(await peopleView({ store, searches, query: '李雷' })).toEqual({ items: [candidate('u1', '陈凯'),
    candidate('u9', '查到的李雷')], contactSearch: 'ok' })
  // No typed name means nothing waited on a directory, so the answer says nothing about one.
  expect(await peopleView({ store, searches, query: '   ' })).toEqual({ items: [candidate('u1', '陈凯')] })
  store.close()
})

it('asks only the Sources that are installed, enabled and can search', () => {
  const kinds = new Map([
    ['dingtalk', { people: { search: async () => [] } }],
    ['feishu', {}],
  ])
  const sources = {
    instances: () => [{ id: 'dingtalk', kind: 'dingtalk', installed: true, enabled: true },
      { id: 'github', kind: 'github', installed: false, enabled: true },
      { id: 'feishu', kind: 'feishu', installed: true, enabled: false }],
    kind: (id: string) => kinds.get(id),
  }
  const host = { context: () => { throw new Error('no Source context is asked for here') } }
  expect(directorySearches(sources as never, host as never)).toHaveLength(1)
  expect(directorySearches(sources as never, host as never, 'dingtalk')).toHaveLength(1)
  // A list that names another Source asks nobody.
  expect(directorySearches(sources as never, host as never, 'feishu')).toHaveLength(0)
})