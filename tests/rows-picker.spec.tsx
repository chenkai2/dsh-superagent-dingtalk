// @vitest-environment jsdom
// A rows column whose values a Source can name: the recorded names beside a typed ID, as the DingTalk reply target needs.
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { SourceField } from '../src/client/settings-kit.tsx'
import type { FieldSpec } from '../src/sources/kind.ts'
import { translator } from './fixtures/panel.tsx'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

/** The DingTalk Source's listened groups, as the kind declares them: a listener, a name, a mode and a reply target. */
const FIELD: FieldSpec = { key: 'groups', type: 'rows', label: { zh: '接收的群', en: 'Groups' }, columns: [
  { key: 'conversationId', type: 'text', label: { zh: '群', en: 'Group' }, pattern: '[^\\s]+',
    choose: { zh: '选择群', en: 'Choose a group' } },
  { key: 'name', type: 'text', label: { zh: '群名（可留空）', en: 'Name (optional)' }, optional: true },
  { key: 'replyConversationId', type: 'text', label: { zh: '回复到（留空=回本群）', en: 'Reply to (empty = this group)' },
    pattern: '[^\\s]*', optional: true, choose: { zh: '选择接收回复的群', en: 'Choose the group that receives replies' } }] }
/** The names the Source recorded, as its `refreshGroupNames` read stores them. */
const LABELS = { 'cid/sourceGroup': '工单群', 'cid/replyGroup': '工单接收群' }
type Row = Record<string, string>

let root: Root | undefined
let container: HTMLElement | undefined
let rows: Row[] = []
/** The list as the form holds it, the way the settings draft does: a saved value the field edits through `onChange`. */
function Harness({ initial }: { initial: Row }) {
  const [value, setValue] = useState<Row[]>([initial])
  return <SourceField field={FIELD} value={value} saved={[initial]} fact={undefined} labels={LABELS}
    onChange={next => { rows = next as Row[]; setValue(next as Row[]) }} />
}
afterEach(() => { act(() => { root?.unmount() }); root = undefined; container?.remove() })

async function mount(initial: Row) {
  rows = [initial]
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<PanelProvider t={translator(zh)}><Harness initial={initial} /></PanelProvider>) })
}
/** The reply-target input of the one row. */
const target = () => document.querySelector<HTMLInputElement>('.dt-rows-item input[list]')!

it('offers the recorded group names beside the reply target, keeping it a field a person can type an ID into', async () => {
  await mount({ conversationId: 'cid/sourceGroup', name: '工单群', replyConversationId: '' })
  // The column renders an input, not a select: a reply target may be a group the deployment has not recorded yet.
  expect(target().getAttribute('aria-label')).toBe('回复到（留空=回本群）')
  const list = document.getElementById(target().getAttribute('list')!)!
  expect([...list.querySelectorAll('option')].map(option => [option.value, option.textContent]))
    .toEqual([['cid/replyGroup', '工单接收群'], ['cid/sourceGroup', '工单群']])
  // A chosen name and a typed ID both reach the row.
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target(), 'cid/replyGroup')
    target().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rows[0]).toEqual({ conversationId: 'cid/sourceGroup', name: '工单群', replyConversationId: 'cid/replyGroup' })
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(target(), 'cid/unlisted')
    target().dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rows[0]!.replyConversationId).toBe('cid/unlisted')
})
