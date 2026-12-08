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
  { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true,
    auto: { zh: '可选：给这一行起个名字', en: 'Optional: a name for this row' } }] }
/** The ciphertext form Stream reports, and the open ID a history read or the directory reports. */
const SEALED = '$:LWCP_v1:$DTfPimNSWhwVJ9fvWaJrnXzcv8PiUJ5s'
const OPEN = 'DXiPwg5VWNUWUkiPlvHiPRo7IPYba66YLhmt'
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
/** One candidate as the host writes it, with the parts a list needs to tell two same-named people apart. */
const candidate = (fields: Partial<ApiResponse<'GET people'>['items'][number]> & { id: string }): ApiResponse<'GET people'>['items'][number] =>
  ({ name: '', source: 'dingtalk', form: 'openDingTalkId', shown: '', facts: [], ...fields })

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
/** The fields of the row: the ID always, and the name only while nothing resolves. */
const rowFields = () => [...document.querySelectorAll<HTMLInputElement>('.dt-rows-item input')]
const candidates = () => [...document.querySelectorAll<HTMLElement>('.dt-people-choice')].map(button => button.textContent)

it('lists the candidates a Source already knows when the ID field is focused, and fills the row with the one clicked', async () => {
  const asked = host(() => answer([candidate({ id: '11561', name: '陈凯', form: 'staffId', shown: '11561' }),
    candidate({ id: 'DXiP2', name: '小李', shown: '…XiP2' })]))
  await mount()
  expect(candidates()).toEqual([])
  await act(async () => { idField().focus() })
  await flush()
  expect(asked).toEqual(['?source=dingtalk&kind=person'])
  expect(candidates()).toEqual(['陈凯 · 员工ID 11561', '小李 · 钉钉ID …XiP2'])
  await act(async () => { document.querySelectorAll<HTMLButtonElement>('.dt-people-choice')[0]!.click() })
  await flush()
  expect(idField().value).toBe('11561')
  expect(rows[0]).toEqual({ id: '11561', name: '陈凯' })
  // Choosing closes the list, so the row shows what it now holds.
  expect(candidates()).toEqual([])
})

it('searches the directory for a typed name and still accepts an ID neither route knows', async () => {
  const asked = host(() => answer([candidate({ id: '11561', name: '陈凯', form: 'staffId', shown: '11561' })], 'ok'))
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
  expect(candidates()).toEqual(['陈凯 · 员工ID 11561'])
  // The field is not a select: a person nobody has seen and no directory names is still reachable by ID.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(idField(), 'hand-typed-id')
    idField().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(idField().value).toBe('hand-typed-id')
  expect(rows[0]).toEqual({ id: 'hand-typed-id', name: '' })
})

it('says a directory could not be searched, and leaves the field usable while a saved row stays editable', async () => {
  host(() => answer([candidate({ id: '11561', name: '陈凯', form: 'staffId', shown: '11561' })], 'unavailable'))
  await mount({ id: '11561', name: '陈凯' })
  // A row that is already saved keeps its candidates and its editable ID, which a chosen-only column would have hidden.
  expect(idField().value).toBe('11561')
  await act(async () => { idField().focus() })
  // Focusing an ID that is already on the row asks the directory for it, which costs the one search's answer time.
  await flush(400)
  expect(document.querySelector('.dt-people-note')?.textContent).toBe(zh.peopleUnavailable)
  expect(candidates()).toEqual(['陈凯 · 员工ID 11561'])
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(idField(), 'another-id')
    idField().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rows[0]).toEqual({ id: 'another-id', name: '陈凯' })
})
it('writes two people of one name apart by their ID form and staff ID, and saves the plain ID a candidate stands for', async () => {
  host(() => answer([
    candidate({ id: OPEN, name: '陈凯', shown: '…YLhmt', facts: [{ kind: 'staffId', value: '11561' },
      { kind: 'dept', value: '运营研发部', hint: '新浪集团-微博-微博研发中心-运营研发部' }] }),
    candidate({ id: 'DXiPwg5VWNUWXykVh9n5BuobgpokqP4lcS', name: '陈凯', shown: '…p4lcS', facts: [{ kind: 'staffId',
      value: '231604' }, { kind: 'dept', value: '信息安全部', hint: '新浪集团-微博-微博研发中心-信息安全部' }] }),
  ]))
  await mount()
  await act(async () => { idField().focus() })
  await flush()
  // A bare name would leave these two indistinguishable; the form, the tail and the staff ID separate them.
  // Each row carries its own department, which is what tells these two apart beyond the ID tail.
  expect(candidates()).toEqual(['陈凯 · 钉钉ID …YLhmt · 员工ID 11561 · 部门 运营研发部',
    '陈凯 · 钉钉ID …p4lcS · 员工ID 231604 · 部门 信息安全部'])
  // The organization path behind a department waits in the tooltip instead of taking room in the row.
  expect(document.querySelectorAll('.dt-people-choice')[0]!.getAttribute('title'))
    .toBe(`${OPEN} · 新浪集团-微博-微博研发中心-运营研发部`)
  expect(document.querySelectorAll('.dt-people-choice')[1]!.getAttribute('title'))
    .toBe('DXiPwg5VWNUWXykVh9n5BuobgpokqP4lcS · 新浪集团-微博-微博研发中心-信息安全部')
  await act(async () => { document.querySelectorAll<HTMLButtonElement>('.dt-people-choice')[0]!.click() })
  await flush()
  // The candidate's ID is the plain form the host chose, so the row never ends up holding the encrypted one.
  expect(idField().value).toBe(OPEN)
  expect(document.querySelector('.dt-people-caveat')).toBeNull()
})

it('warns in the row when the ID it holds is only the encrypted form', async () => {
  host(() => answer([candidate({ id: SEALED, name: '陈凯', form: 'sealed', shown: '…iUJ5s' })]))
  await mount({ id: SEALED, name: '陈凯' })
  // Read without opening the list: the row itself says the ID may stop matching.
  expect(document.querySelector('.dt-people-caveat')?.textContent).toBe(zh.peopleSealed)
  // The row already holds an ID, so the list that would replace it waits for typing to pause.
  await act(async () => { idField().focus() })
  await flush(400)
  expect(candidates()).toEqual(['陈凯 · 密文 …iUJ5s'])
})

it('stops asking for the name of a person it can name, and still lets an unknown ID be labelled by hand', async () => {
  host(() => answer([candidate({ id: '11561', name: '陈凯', form: 'staffId', shown: '11561' })]))
  await mount()
  await act(async () => { idField().focus() })
  await flush()
  await act(async () => { document.querySelectorAll<HTMLButtonElement>('.dt-people-choice')[0]!.click() })
  await flush()
  // Both cells of the row are filled from the choice, and the name is no longer a field to type in.
  expect(rows[0]).toEqual({ id: '11561', name: '陈凯' })
  expect(rowFields()).toHaveLength(1)
  expect(document.querySelector('.dt-rows-item .dt-row-label')?.textContent).toBe('陈凯 · 员工ID 11561')
  // An ID nobody resolves keeps a field for a label of one's own, which is all a row of a bare ID would have.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(idField(), 'hand-typed-id')
    idField().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rowFields()).toHaveLength(2)
  const name = document.querySelectorAll<HTMLInputElement>('.dt-rows-item input')[1]!
  // The field asks for the label only, so nobody mistakes it for a required name.
  expect(name.getAttribute('placeholder')).toBe('可选：给这一行起个名字')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, '某台机器人')
    name.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rows[0]).toEqual({ id: 'hand-typed-id', name: '某台机器人' })
  // Clearing the ID clears the name with it: a name without a person would label nothing.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(idField(), '')
    idField().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rows[0]).toEqual({ id: '', name: '' })
})
