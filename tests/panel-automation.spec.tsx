// @vitest-environment jsdom
// The DingTalk automation page: adding and saving a routine, an invalid regular expression, and the run records.
import { expect, it, vi } from 'vitest'
import type { SourceView } from '../src/client/api.ts'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, at, all, find, click, type, text, field } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

/** The DingTalk Source the automation page belongs to, with the group names its recorded list holds. */
const dingtalk = (): SourceView => ({
  id: 'dingtalk', kind: 'dingtalk', title: { zh: '钉钉', en: 'DingTalk' }, description: { zh: '', en: '' }, installed: true,
  value: { enabled: true, config: {} }, revision: 0, restarts: [], fields: [], facts: {},
  labels: { 'cid/alerts': '告警通知群', 'cid/ops': '运维群' }, botLabels: {},
})
/** Open the panel on Settings → Source and switch the DingTalk card to its automation sub-page. */
async function openAutomation() {
  server.extraSources = [dingtalk()]
  at({ page: 'settings', query: { group: 'source' } })
  await mount()
  await click(find(zh['automationTab.routines'], '[role="tab"]'))
}

it('adds a routine, saves it into the Executor block, and shows the saved rule again', async () => {
  await openAutomation()
  // The page states all three safety notes before a person can save anything.
  expect(all('.dt-automation-warnings li').map(item => item.textContent)).toEqual([zh.automationWarnIdentity,
    zh.automationWarnReadOnly, zh.automationWarnConfirm])
  await click(zh.automationAdd)
  // The group fields offer the names the Source recorded; a typed conversation id is still the route for any other.
  expect(all('.dt-routine datalist option').map(option => option.getAttribute('value'))).toEqual(['cid/alerts', 'cid/ops'])
  await type(field<HTMLInputElement>(zh.automationName), '查看磁盘')
  await type(field<HTMLInputElement>(zh.automationGroup), 'cid/alerts')
  await type(field<HTMLInputElement>(zh.automationMatches), '^磁盘')
  await type(field<HTMLTextAreaElement>(zh.automationCommand), 'df -h')
  await type(field<HTMLSelectElement>(zh.automationStdin), 'none')
  // The number fields carry the server's own bounds, so a value out of range is refused before the round trip.
  expect(field<HTMLInputElement>(zh.automationTimeout).min).toBe('5')
  expect(field<HTMLInputElement>(zh.automationTimeout).max).toBe('900')
  expect(field<HTMLInputElement>(zh.automationConfirmTtl).min).toBe('1')
  expect(field<HTMLInputElement>(zh.automationConfirmTtl).max).toBe('720')
  // The sender field says which identifier it takes, because a display name never matches.
  expect(text()).toContain(zh.automationSenderHint)
  await type(field<HTMLInputElement>(zh.automationTimeout), '30')
  await type(field<HTMLInputElement>(zh.automationReportTo), 'cid/ops')
  await type(field<HTMLInputElement>(zh.automationConfirmKeyword), '确认')
  await type(field<HTMLInputElement>(zh.automationConfirmCommand), 'rm -rf /tmp/cache')
  await type(field<HTMLInputElement>(zh.automationConfirmTtl), '24')
  await click(zh.save)
  expect(server.requests.filter(request => request.method === 'PUT').map(request => request.path)).toEqual(['settings/executor'])
  // The rule is stored inside the Executor block, and the rest of that block is saved back unchanged.
  expect(server.settings.executor.maxWorkers).toBe(3)
  expect(server.routines).toEqual([{ id: expect.stringMatching(/^routine-/) as unknown as string, name: '查看磁盘', enabled: true,
    when: { group: 'cid/alerts', matches: '^磁盘' }, run: { command: 'df -h', stdin: 'none', timeoutSeconds: 30 },
    report: { to: 'cid/ops' }, confirm: { keyword: '确认', command: 'rm -rf /tmp/cache', ttlHours: 24 } }])
  expect(all('.dt-savebar')).toHaveLength(0)
  // Reading it back: the card shows the saved rule after the page is mounted again.
  await remount()
  await click(find(zh['automationTab.routines'], '[role="tab"]'))
  expect(document.querySelector('.dt-routine .dt-card-title')?.textContent).toBe('查看磁盘')
  // A saved rule starts folded, so the values are read after its head is opened.
  await click(zh.automationExpand.replace('{name}', '查看磁盘'))
  expect(field<HTMLInputElement>(zh.automationGroup).value).toBe('cid/alerts')
  expect(field<HTMLInputElement>(zh.automationReportTo).value).toBe('cid/ops')
})

it('says a regular expression is invalid where it is typed, and refuses to save it', async () => {
  await openAutomation()
  await click(zh.automationAdd)
  await type(field<HTMLInputElement>(zh.automationName), '查看磁盘')
  await type(field<HTMLInputElement>(zh.automationGroup), 'cid/alerts')
  await type(field<HTMLInputElement>(zh.automationReportTo), 'cid/ops')
  await type(field<HTMLInputElement>(zh.automationMatches), '([unclosed')
  // The card carries the engine's own words, so an expression nobody can match is never saved silently.
  expect(document.querySelector('.dt-routine [role="alert"]')?.textContent).toMatch(/^正则表达式无效：.+/)
  await click(zh.save)
  expect(server.requests.some(request => request.method === 'PUT')).toBe(false)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.automationSaveBlocked)
  // The draft stays editable, so correcting the expression is enough to save it.
  await type(field<HTMLInputElement>(zh.automationMatches), '^磁盘')
  expect(document.querySelector('.dt-routine [role="alert"]')).toBeNull()
  await click(zh.save)
  expect(server.routines).toHaveLength(1)
})

it('refuses a save that leaves out a field a run cannot do without', async () => {
  await openAutomation()
  await click(zh.automationAdd)
  await type(field<HTMLInputElement>(zh.automationName), '查看磁盘')
  // No group and no report group: the rule would match nothing and could report nowhere.
  await click(zh.save)
  expect(server.requests.some(request => request.method === 'PUT')).toBe(false)
  expect(document.querySelector('.dt-toast')?.textContent).toBe(zh.automationIncomplete)
  // Filling them is all the save needed.
  await type(field<HTMLInputElement>(zh.automationGroup), 'cid/alerts')
  await type(field<HTMLInputElement>(zh.automationReportTo), 'cid/ops')
  await type(field<HTMLTextAreaElement>(zh.automationCommand), 'df -h')
  await click(zh.save)
  expect(server.routines).toHaveLength(1)
})

it('renders each run with its own state badge and opens a failed run\'s error on request', async () => {
  server.routineRuns = [
    { id: 'run-5', routine: '查看磁盘', state: 'expired', startedAt: '2026-09-23T00:04:00Z', summary: '开售护航已就绪' },
    { id: 'run-4', routine: '查看磁盘', state: 'pending', startedAt: '2026-09-23T00:03:00Z', summary: '开售护航已就绪' },
    { id: 'run-3', routine: '查看磁盘', state: 'failed', startedAt: '2026-09-23T00:02:00Z', summary: '磁盘只剩 1%',
      error: 'df: /data: Permission denied' },
    { id: 'run-2', routine: '查看磁盘', state: 'succeeded', startedAt: '2026-09-23T00:01:00Z', summary: '已用 82%' },
    { id: 'run-1', routine: '查看磁盘', state: 'running', startedAt: '2026-09-23T00:00:00Z' },
  ]
  await openAutomation()
  const rows = all('.dt-routine-runs tbody tr')
  expect(rows.map(row => row.querySelector('.dt-tag')?.textContent)).toEqual([zh['automationRun.expired'],
    zh['automationRun.pending'], zh['automationRun.failed'], zh['automationRun.succeeded'], zh['automationRun.running']])
  expect(rows.map(row => row.querySelector('.dt-tag')?.getAttribute('data-tone')))
    .toEqual(['neutral', 'warning', 'danger', 'success', 'info'])
  expect(rows.map(row => row.children[0]?.textContent)).toEqual(['run-5', 'run-4', 'run-3', 'run-2', 'run-1'])
  // The error belongs to the failed row only, and stays folded until it is asked for.
  expect(text()).not.toContain('df: /data: Permission denied')
  await click(rows[2]!.querySelector<HTMLElement>('.dt-textlink')!)
  expect(text()).toContain('df: /data: Permission denied')
  await click(rows[2]!.querySelector<HTMLElement>('.dt-textlink')!)
  expect(text()).not.toContain('df: /data: Permission denied')
})

it('says the run records are missing when the host does not serve them, instead of showing an empty history', async () => {
  // A host without the route answers an empty 404, which must read as a missing endpoint rather than as no runs.
  const answered = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => String(url).includes('routines/runs')
    ? new Response(null, { status: 404 })
    : answered(url, init))
  await openAutomation()
  expect(text()).toContain(zh.automationRunsMissing.split('{')[0])
  expect(text()).not.toContain(zh.automationRunsEmpty)
})
