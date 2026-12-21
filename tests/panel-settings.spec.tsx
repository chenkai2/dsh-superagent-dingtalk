// @vitest-environment jsdom
// The Settings groups, drafts, save bars and history.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { Fields } from '../src/client/settings-kit.tsx'
import { expect, it, onTestFinished } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { usePanel, mount, remount, settle, all, find, tab, click, type, text, field } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('keeps a person\'s own value where another save changed the same setting, and says so', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  server.settings = { ...server.settings, executor: { ...server.settings.executor, maxWorkers: 4 } }
  server.revisions.executor = 1
  await click(zh.save)
  expect(document.querySelector('.dt-savebar [role="alert"]')?.textContent).toBe(zh.saveConflict)
  expect(field<HTMLInputElement>(zh.maxWorkers).value).toBe('6')
  await click(zh.save)
  expect(server.settings.executor.maxWorkers).toBe(6)
})

it('saves the Eval block on the Policy settings and the Executor with its execution environment on the Execution settings, each against its own revision', async () => {
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh['mode.auto'])
  await type(field<HTMLInputElement>(zh.evalTimeout), '180')
  const [provider, model] = all('.dt-model input')
  await type(provider as HTMLInputElement, 'worker-provider'); await type(model as HTMLInputElement, 'worker-model')
  await click(zh.save)
  expect(server.settings.eval).toEqual({ mode: 'auto', timeoutSeconds: 180, model: { provider: 'worker-provider', model: 'worker-model' } })
  await click(find(zh['promptPart.runtime/work'], '.dt-settings-link'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '5')
  // An empty root uses the default directory, which the field names instead of looking set, and says the setting no longer
  // places a Ticket.
  expect(field<HTMLInputElement>(zh.executionDirectory).closest('.dt-field')!.querySelector('small')?.textContent)
    .toBe('留空时用 /srv/dsh-superagent/work；工单目录仍在 <stateDir>/worktrees 下')
  await type(field<HTMLInputElement>(zh.executionDirectory), '/srv/work')
  // A variable picked from the list goes where the caret is in the prepare command.
  const prepare = field<HTMLTextAreaElement>(zh.prepareCommand)
  await type(prepare, 'git worktree add ')
  prepare.setSelectionRange(17, 17)
  await click('可用的环境变量 3')
  expect(all('.dt-table tbody tr').map(row => row.textContent)).toEqual(['DSH_SUPERAGENT_DIR工单的执行目录执行器', 'DSH_SUPERAGENT_NAME工单短名执行器',
    'DSH_SUPERAGENT_GITHUB_REPOSITORY仓库GitHub · 已关闭'])
  await click('DSH_SUPERAGENT_DIR')
  expect(field<HTMLTextAreaElement>(zh.prepareCommand).value).toBe('git worktree add "$DSH_SUPERAGENT_DIR"')
  await type(field<HTMLInputElement>(zh.blockedCommands), 'gh-personal  gh.other')
  const [workerProvider, workerModel, effort] = all('.dt-model input')
  await type(workerProvider as HTMLInputElement, 'worker-provider'); await type(workerModel as HTMLInputElement,
    'worker-model'); await type(effort as HTMLInputElement, 'high')
  expect([...document.querySelectorAll('#dt-worker-model-efforts option')].map(option => option.getAttribute('value'))).toEqual(['high'])
  await click(zh.save)
  expect(server.settings.executor).toEqual({ maxWorkers: 5, directory: '/srv/work',
    prepare: 'git worktree add "$DSH_SUPERAGENT_DIR"', blockedCommands: ['gh-personal', 'gh.other'], workerMcp: [], workerPlugins: [], routines: [], model: {
      provider: 'worker-provider', model: 'worker-model', reasoningEffort: 'high' } })
  expect(server.requests.filter(request => request.method === 'PUT').map(request => request.path)).toEqual(['settings/eval',
    'settings/executor'])
})

it('loads configuration history on demand with localized changes, Source field labels and notified Tickets', async () => {
  server.history = { current: 3, policyVersion: 'abcdef1234567890', items: [{ revision: 3, savedAt: '2026-09-22T00:00:00Z',
    source: 'sync', policyVersion: 'abcdef1234567890', policyChanged: true, notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
    changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceRowsAdded', source: 'feishu', field: 'allowed', items: ['Bob'],
      part: true }, { code: 'sourceField', source: 'feishu', field: 'syncChat', from: '', to: 'oc_team', part: true }] }] }
  await mount()
  await click(zh['tab.eval'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(server.requests.some(request => request.path === 'policy/history')).toBe(false)
  await click(zh.configHistory)
  for (const expected of ['第 3 次保存 · 从群同步', '生成策略版本 abcdef12', '接单模式：关闭 → 仅观察', '飞书 · 能发起工作的飞书用户 新增：Bob', '飞书 · 同步来源群：未设置 → oc_team',
    '因策略变更通知了 1 个进行中的工单：修复回归']) expect(text()).toContain(expected)
})

it('shows save and discard only while a settings block has edits, at the end of that block', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  expect(all('.dt-savebar')).toHaveLength(1)
  await type(field<HTMLInputElement>(zh.maxWorkers), '3')
  expect(all('.dt-savebar')).toHaveLength(0)
  await type(field<HTMLInputElement>(zh.maxWorkers), '6')
  await click(zh.discard)
  expect(all('.dt-savebar')).toHaveLength(0)
  // A save submitted from a field keeps the focus there; one from the bar hands it to the block when the bar closes.
  const workers = field<HTMLInputElement>(zh.maxWorkers)
  await type(workers, '5')
  workers.focus()
  await act(async () => { workers.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }); await settle()
  expect(server.settings.executor.maxWorkers).toBe(5)
  expect(document.activeElement).toBe(workers)
  await type(workers, '4')
  const save = find(zh.save)
  save.focus()
  await click(save)
  expect(all('.dt-savebar')).toHaveLength(0)
  expect(document.activeElement).toBe(workers.form)
  await click(find(zh['term.source'], '.dt-settings-link'))
  expect(all('.dt-savebar')).toHaveLength(0)
  const github = all('.dt-card').find(card => card.querySelector('.dt-card-title')?.textContent === 'GitHub')!
  await type(field<HTMLInputElement>('智能体的 GitHub CLI'), 'gh-other')
  expect(github.lastElementChild!.classList.contains('dt-savebar')).toBe(true)
  // The agent CLI is read by setup, so the bar warns that saving restarts dsh-superagent and interrupts running work.
  expect(github.lastElementChild!.textContent).toContain('2 个进行中的派工会中断')
})

it('gives the focus back to the field that had it once a block\'s save ends', async () => {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  onTestFinished(() => { act(() => { root.unmount() }); container.remove() })
  const render = (disabled: boolean) => act(async () => { root.render(<Fields disabled={disabled}><input aria-label="value" /></Fields>) })
  await render(false)
  const input = container.querySelector('input')!
  input.focus()
  await render(true)
  // jsdom does not blur a control when it becomes disabled; move focus away manually.
  const elsewhere = document.createElement('button'); document.body.append(elsewhere); elsewhere.focus(); elsewhere.remove()
  expect(document.activeElement).toBe(document.body)
  await render(false)
  expect(document.activeElement).toBe(input)
})

it('lists the settings groups stages first, opens each stage\'s group from its status, and returns to the last group opened',
  async () => {
  await mount()
  await click(tab(zh['tab.settings']))
  expect(all('.dt-settings-link').map(link => link.textContent)).toEqual(['来源', '评估', '执行', '提示词', '部署'])
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['term.source'])
  for (const [tab, group] of [['来源', '来源'], ['评估', '评估'], ['执行', '执行']] as const) {
    await click(find(tab, '[role="tab"]'))
    await click(find(zh['tab.settings'], '.dt-status-head button'))
    expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(group)
  }
  // The Trigger stage has no settings, so its status offers none.
  await click(tab(zh['tab.trigger']))
  expect(all('.dt-status-head button').map(button => button.textContent)).not.toContain(zh['tab.settings'])
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
  await click(tab(zh['tab.trigger']))
  await remount()
  await click(tab(zh['tab.settings']))
  expect(document.querySelector('.dt-settings-link[aria-current="page"]')?.textContent).toBe(zh['promptPart.runtime/work'])
})

it('opens a folder picker beside the work root, lists one directory at a time, and fills the field without saving', async () => {
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const root = () => field<HTMLInputElement>(zh.executionDirectory)
  const shown = () => document.querySelector('.dt-folder-path')?.textContent
  expect(root().value).toBe('')
  // An empty root asks the host to start where the setting would take effect: the configured root, else home.
  await click(zh.folderPickerOpen)
  expect(shown()).toBe('/home/person')
  expect(all('.dt-folder-entry').map(entry => entry.textContent)).toEqual(['alpha', 'beta'])
  await click(find('alpha', '.dt-folder-entry'))
  expect(shown()).toBe('/home/person/alpha')
  expect(all('.dt-folder-entry').map(entry => entry.textContent)).toEqual(['nested'])
  // The parent is one step up, and the listing follows the path rather than staying on the directory that was opened.
  await click(zh.folderPickerUp)
  expect(shown()).toBe('/home/person')
  await click(find('alpha', '.dt-folder-entry'))
  await click(zh.folderPickerChoose)
  expect(document.querySelector('.dt-folder-picker')).toBeNull()
  expect(root().value).toBe('/home/person/alpha')
  // Choosing is a draft edit: the setting changes only through the ordinary save, which has not run.
  expect(server.requests.some(request => request.method === 'PUT')).toBe(false)
  expect(server.settings.executor.directory).toBe('')
})

it('says in the folder picker that a directory is empty and that a long listing was cut, instead of a blank list', async () => {
  server.browse = path => {
    const entries = (here: string, names: string[]) => ({ path: here, parent: '/srv', entries: names.map(name => ({ name,
      path: `${here}/${name}` })) })
    if (path === undefined || path === '/srv') return entries('/srv', ['big', 'empty'])
    if (path === '/srv/empty') return entries('/srv/empty', [])
    // What the host sends for a directory of more than its limit: the first entries, and that it cut the rest.
    return { ...entries('/srv/big', Array.from({ length: 200 }, (_, index) => `dir-${index}`)), truncated: true }
  }
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh.folderPickerOpen)
  await click(find('empty', '.dt-folder-entry'))
  expect(document.querySelector('.dt-folder-picker')?.textContent).toContain(zh.folderPickerEmpty)
  expect(all('.dt-folder-entry')).toHaveLength(0)
  await click(zh.folderPickerUp)
  await click(find('big', '.dt-folder-entry'))
  expect(all('.dt-folder-entry')).toHaveLength(200)
  expect(document.querySelector('.dt-folder-picker')?.textContent).toContain(zh.folderPickerTruncated.replaceAll('{count}', '200'))
})

it('says in the folder picker why a directory cannot be read, and still lets a person step up out of it', async () => {
  server.browse = path => path === '/srv'
    ? { path: '/srv', parent: '/', entries: [{ name: 'work', path: '/srv/work' }] }
    : { path: '/srv/gone', parent: '/srv', entries: [], problem: '/srv/gone does not exist' }
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  await click(zh.folderPickerOpen)
  const dialog = () => document.querySelector('.dt-folder-picker')!
  expect(dialog().querySelector('.dt-folder-path')?.textContent).toBe('/srv/gone')
  expect(dialog().querySelector('[role="alert"]')?.textContent)
    .toBe(zh.folderPickerProblem.replace('{detail}', '/srv/gone does not exist'))
  // A directory that cannot be listed cannot be chosen either, and a blank list would hide both facts.
  expect(find(zh.folderPickerChoose).hasAttribute('disabled')).toBe(true)
  expect(all('.dt-folder-entry')).toHaveLength(0)
  await click(zh.folderPickerUp)
  expect(dialog().querySelector('.dt-folder-path')?.textContent).toBe('/srv')
  expect(dialog().querySelector('[role="alert"]')).toBeNull()
  expect(all('.dt-folder-entry').map(entry => entry.textContent)).toEqual(['work'])
  expect(find(zh.folderPickerChoose).hasAttribute('disabled')).toBe(false)
})

it('says on the Execution settings which plugin or MCP server did not mount, and why, so a log line is not the only trace', async () => {
  // Two hours ago: far enough back to read as a past attempt, close enough to stay in the
  // relative form this test checks. A fixed date would drift into an absolute one.
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
  server.mountFailures = [
    { kind: 'mcp', name: 'dbx', code: 'not-configured', reason: 'the profile no longer configures dbx', attempts: 2,
      at: twoHoursAgo.toISOString() },
    { kind: 'plugin', name: '@acme/memory', code: 'not-installed', reason: 'Cannot find package', attempts: 1,
      at: new Date(twoHoursAgo.getTime() + 60_000).toISOString() },
  ]
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  const rows = all('.dt-mount-failures li').map(row => row.textContent)
  expect(rows).toHaveLength(2)
  // The row says which name, why in the interface language, how often, and when the last attempt was.
  expect(rows[0]).toMatch(new RegExp(`^dbx${zh['mountFailure.not-configured']} · 已失败 2 次 · .*前the profile no longer configures dbx$`))
  expect(rows[1]).toMatch(new RegExp(`^@acme/memory${zh['mountFailure.not-installed']} · 已失败 1 次 · .*前Cannot find package$`))
})

it('lists each plugin the settings do not offer with its own reason, instead of one sentence that speaks for all of them', async () => {
  server.skippedPlugins = [
    { name: '@chenkai114/dsh-superagent-dingtalk', reason: 'self' },
    { name: '@acme/legacy-mount', reason: 'not-a-worker-plugin' },
  ]
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  // Each line carries the reason of that name; the second one is a code this panel has no words for, so it reads as itself.
  expect(all('.dt-skipped-plugins li').map(row => row.textContent)).toEqual([
    `@chenkai114/dsh-superagent-dingtalk — ${zh['extrasSkip.self']}`,
    '@acme/legacy-mount — not-a-worker-plugin',
  ])
  // A name the settings do not offer is still not offered for checking, so these rows stay unselectable.
  expect(all('.dt-picklist input[type="checkbox"]').map(box => box.getAttribute('aria-label'))
    .filter(label => label?.includes('@chenkai114/dsh-superagent-dingtalk') || label?.includes('@acme/legacy-mount')))
    .toEqual([])
})

it('shows the code itself for a skip reason this panel has no words for, rather than dropping the line', async () => {
  server.skippedPlugins = [{ name: '@acme/legacy-mount', reason: 'retired-mount-point' }]
  await mount()
  await click(zh['tab.execution'])
  await click(find(zh['tab.settings'], '.dt-status-head button'))
  expect(all('.dt-skipped-plugins li').map(row => row.textContent)).toEqual(['@acme/legacy-mount — retired-mount-point'])
})
