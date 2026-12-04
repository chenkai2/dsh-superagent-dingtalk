// @vitest-environment jsdom
// The ID cell of a Policy list: the candidates a Source knows, the directory behind a typed name, and a typed ID.
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { SourceField } from '../src/client/settings-kit.tsx'
import type { ApiResponse } from '../src/app/api.ts'
import type { FieldSpec } from '../src/sources/kind.ts'
import { translator } from './fixtures/panel.tsx'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

/** The two policy lists the DingTalk Source offers, as the kind declares them. */
const FIELD: FieldSpec = { key: 'allowed', type: 'rows', label: { zh: '能发起工作的钉钉用户', en: 'DingTalk users' }, columns: [
  { key: 'id', type: 'text', label: { zh: 'staffId / openDingTalkId', en: 'staffId / openDingTalkId' }, pattern: '[^\\s]+',
    people: { source: 'dingtalk', only: 'person', label: { zh: '选择候选，或直接填 id', en: 'Pick a candidate, or type an id' } } },
  { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }
type Row = Record<string, string>

let root: Root | undefined
let container: HTMLElement | undefined
let rows: Row[] = []
/** The list as the form holds it, the way the settings draft does: a saved value the field edits through `onChange`. */
function Harness({ initial }: { initial: Row }) {
  const [value, setValue] = useState<Row[]>([initial])
  return <SourceField field={FIELD} value={value} saved={[]} fact={undefined} labels={{}}
    onChange={next => { rows = next as Row[]; setValue(next as Row[]) }} />
}
afterEach(() => { act(() => { root?.unmount() }); root = undefined; container?.remove(); vi.unstubAllGlobals(); vi.useRealTimers() })

/** Answer the panel with `people`, recording every candidate request, and fail everything else as a stopped host does. */
function host(people: () => ApiResponse<'GET people'>, asked: string[] = []) {
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('/orchestrator/api/people')) return new Response(null, { status: 404 })
    asked.push(url.slice(url.indexOf('?')))
    return new Response(JSON.stringify(people()), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  return asked
}
const answer = (items: ApiResponse<'GET people'>['items'], contactSearch?: 'ok' | 'unavailable'):
ApiResponse<'GET people'> => ({ items, ...contactSearch ? { contactSearch } : {} })

async function mount(row: Row = { id: '', name: '' }) {
  rows = [row]
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(<PanelProvider t={translator(zh)}><Harness initial={row} /></PanelProvider>)
  })
}
const flush = async (ms = 0) => { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) }) }
const idField = () => document.querySelector<HTMLInputElement>('.dt-people input')!
const candidates = () => [...document.querySelectorAll<HTMLElement>('.dt-people-choice')].map(button => button.textContent)

it('lists the candidates a Source already knows when the ID field is focused, and fills the row with the one clicked', async () => {
  const asked = host(() => answer([{ id: '11561', name: '陈凯', source: 'dingtalk' },
    { id: 'DXiP2', name: '小李', source: 'dingtalk' }]))
  await mount()
  expect(candidates()).toEqual([])
  await act(async () => { idField().focus() })
  await flush()
  expect(asked).toEqual(['?source=dingtalk&kind=person'])
  expect(candidates()).toEqual(['陈凯 — 11561', '小李 — DXiP2'])
  await act(async () => { document.querySelectorAll<HTMLButtonElement>('.dt-people-choice')[0]!.click() })
  await flush()
  expect(idField().value).toBe('11561')
  expect(rows[0]).toEqual({ id: '11561', name: '' })
  // Choosing closes the list, so the row shows what it now holds.
  expect(candidates()).toEqual([])
})

it('searches the directory for a typed name and still accepts an ID neither route knows', async () => {
  const asked = host(() => answer([{ id: '11561', name: '陈凯', source: 'dingtalk' }], 'ok'))
  await mount()
  await act(async () => { idField().focus() })
  await flush()
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(idField(), '陈凯')
    idField().dispatchEvent(new Event('input', { bubbles: true }))
  })
  // Typing pauses before the directory is asked, so a name costs one search rather than one per letter.
  await flush(400)
  expect(asked).toEqual(['?source=dingtalk&kind=person', '?source=dingtalk&kind=person&q=%E9%99%88%E5%87%AF'])
  expect(candidates()).toEqual(['陈凯 — 11561'])
  // The field is not a select: a person nobody has seen and no directory names is still reachable by ID.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(idField(), 'hand-typed-id')
    idField().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(idField().value).toBe('hand-typed-id')
  expect(rows[0]).toEqual({ id: 'hand-typed-id', name: '' })
})

it('says a directory could not be searched, and leaves the field usable while a saved row stays editable', async () => {
  host(() => answer([{ id: '11561', name: '陈凯', source: 'dingtalk' }], 'unavailable'))
  await mount({ id: '11561', name: '陈凯' })
  // A row that is already saved keeps its candidates and its editable ID, which a chosen-only column would have hidden.
  expect(idField().value).toBe('11561')
  await act(async () => { idField().focus() })
  // Focusing an ID that is already on the row asks the directory for it, which costs the one search's answer time.
  await flush(400)
  expect(document.querySelector('.dt-people-note')?.textContent).toBe(zh.peopleUnavailable)
  expect(candidates()).toEqual(['陈凯 — 11561'])
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(idField(), 'another-id')
    idField().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rows[0]).toEqual({ id: 'another-id', name: '陈凯' })
})