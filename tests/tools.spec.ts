/** Session tool registration, role-scoped resource reads, and routing/settings tool contracts. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TICKET_STATES } from '../src/app/cards.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { UserError, key } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { RESOURCES } from '../src/app/resources.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { IM_WORDS, NOTE_WORDS, wordCount } from '../src/infra/text.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ')
/** The Markdown bodies of the replies the bot sent, in call order. */
const markdowns = () => vi.mocked(Commands.prototype.lark).mock.calls.map(([args]) => args)
  .filter(args => args.includes('--markdown')).map(args => args[args.indexOf('--markdown') + 1])
  .filter((text): text is string => text !== undefined)
/** The most code points of `title` that an acknowledgement quoting it could hold, tried at every length. */
const quotable = (title: string): number => {
  const chars = Array.from(title)
  let best = 0
  for (let length = 0; length <= chars.length; length++) {
    if (wordCount(`收到：${chars.slice(0, length).join('')}…`) <= IM_WORDS) best = length
  }
  return best
}
/** How many code points an acknowledgement quoted: its text between the prefix and the closing ellipsis. */
const quoted = (acknowledgement: string): number => Array.from(acknowledgement.slice('收到：'.length)).length - 1
const read = (resource: string, page: { offset?: number; limit?: number } = {}) =>
  h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, ...page })

it('reads the lists, a ticket, a decision, the settings, the prompts and the models as resources', async () => {
  const { ticket, trigger } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.acceptedTicket(feishu('2', '@bot 再修一个'))
  const tickets = await read('tickets', { limit: 1 })
  expect(tickets).toEqual({ items: [expect.objectContaining({ ticket_id: expect.any(String), state: 'working' })], next_offset: 1 })
  expect(await read('tickets', { offset: 1 })).toMatchObject({ items: [expect.objectContaining({ ticket_id: ticket.id })], next_offset: null })
  const triggers = await read('triggers') as { items: { trigger_id: string }[] }
  expect(triggers.items.map(item => item.trigger_id)).toEqual([expect.any(String), trigger.id])
  expect(await read('threads')).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ tickets: [ticket.id] })]) })
  const decisions = await read('decisions') as { items: { decision_id: string; read: string }[] }
  const accepted = expect.objectContaining({ kind: 'accept', ticket_id: ticket.id, trigger_ids: [trigger.id], read: expect.stringMatching(/^decision\//) })
  expect(decisions.items).toContainEqual(accepted)
  expect(await read(decisions.items.at(-1)!.read)).toMatchObject({ kind: 'accept', ticket_id: ticket.id, mandate: { strength: 'explicit' } })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ ticket_id: ticket.id, state: 'working', directory: ticket.execution!.directory,
    trigger_id: trigger.id, assignments: { items: [expect.objectContaining({ state: 'running' })] }, assignment: `ticket/${ticket.id}/assignment` })
  // The settings name each block's revision and hold the small blocks; a block reads whole by the name a save takes.
  const settings = await read('settings')
  expect(settings).toMatchObject({ eval: { value: { mode: 'auto' } }, policy: { revision: expect.any(Number), allowed: { feishu: 1, github: 1 }, read: 'settings/policy' },
    pause: { value: { paused: false } }, sources: expect.arrayContaining([expect.objectContaining({ id: 'github', read: 'settings/source:github' })]) })
  expect(JSON.stringify(settings)).not.toContain('ou_alice')
  for (const block of ['policy', 'eval', 'executor', 'pause', 'source:github']) {
    const page = await read(`settings/${block}`) as { text: string }
    expect(JSON.parse(page.text)).toEqual({ block, revision: h.runtime.store.blockRevision(block as 'policy'), value: h.runtime.settings.block(block).value })
  }
  expect(JSON.parse((await read('settings/policy') as { text: string }).text).value.sources.feishu.allowed).toEqual([{ id: 'ou_alice', name: 'Alice' }])
  await expect(read('settings/source:retired')).rejects.toThrow('Unknown settings block')
  const skills = { built_in: ['dsh-superagent-feishu', 'dsh-superagent-github'], team: [] }
  expect(await read('prompts')).toMatchObject({ revision: 0, read: 'prompts/0', skills, items: [expect.objectContaining({ revision: 0 })], next_offset: null })
  const models = [{ id: 'm1', name: 'One' }, { id: 'm2', name: 'Two' }]
  const catalog = { default: { provider: 'p', model: 'm1' }, groups: [{ id: 'p', name: 'Provider', models }], failures: [] }
  Object.assign(h.controller, { modelCatalog: vi.fn(async () => catalog) })
  expect(await read('models')).toMatchObject({ providers: [{ id: 'p', count: 2, read: 'models/p' }], roles: expect.any(Object) })
  expect(await read('models/p', { limit: 1 })).toEqual({ items: [models[0]], next_offset: 1 })
  await expect(read('ticket')).rejects.toThrow('Unknown context resource')
  // A list page holds at most 50 items, the prompt history too.
  const config = h.runtime.prompts.current().config
  for (let revision = 0; revision < 51; revision++) h.runtime.prompts.save({ ...config, scope: `Scope ${revision}.` }, revision, 'panel')
  expect(await read('prompts', { limit: 8000 })).toMatchObject({ items: expect.objectContaining({ length: 50 }), next_offset: 50 })
})

it('lists in prompts the built-in parts whose text changed since the team overrode them, and the built-in parts in prompts/defaults', async () => {
  const read = (resource: string, offset = 0) => h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, offset, limit: 8000 })
  expect(await read('prompts')).not.toHaveProperty('default_changed')
  // An override edited from the built-in text of an earlier version.
  h.runtime.prompts.save({ ...defaultPrompts(), overrides: { 'runtime/dispatch': { text: '## dispatch\nOurs.', base: 'earlier' } } }, 0, 'panel')
  expect(await read('prompts')).toMatchObject({ default_changed: ['runtime/dispatch'] })
  // A text page at a time, which the whole text joins.
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read('prompts/defaults', offset) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  const defaults = JSON.parse(text) as { parts: Record<string, string> }
  expect(defaults.parts).toEqual(Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text])))
})

it('saves with the prompt save tool an override without its base, refuses a part no version has, and drops a removed one read back', async () => {
  const save = (overrides: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save',
    { config: { ...defaultPrompts(), overrides }, baseRevision: h.runtime.prompts.current().revision })
  await expect(save({ constructor: { text: 'x' } })).rejects.toThrow(new UserError('unknownPromptPart', { part: 'constructor' }))
  await save({ 'runtime/dispatch': { text: '## dispatch\nOurs.' } })
  const dispatch = { text: '## dispatch\nOurs.', base: builtInBase(builtInParts()['runtime/dispatch'].text) }
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The saved version overrides a part this version no longer has: saving back the configuration as read drops it.
  const { revision } = h.runtime.prompts.current(), read = { ...defaultPrompts(), overrides: { 'runtime/dispatch': dispatch,
    'runtime/retired': { text: 'Old.', base: 'b' } } }
  h.runtime.store.set(KV.prompts.version(revision + 1), { revision: revision + 1, previousRevision: revision, savedAt: '', source: 'panel', config: read })
  h.runtime.store.set(KV.prompts.revision, revision + 1)
  await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config: read, baseRevision: revision + 1 })
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The tool describes the overrides once, in its schema.
  const tool = h.tools.get(h.runtime.masterId)!.get('orchestrator_prompts_save') as unknown as { description: string }
  expect(tool.description).not.toContain('overrides')
})

it('keeps the main Session\'s resources from an Executor Session, which lists only its own', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  for (const resource of ['tickets', 'triggers', 'threads', 'decisions', 'settings', 'prompts', 'models']) {
    await expect(h.runTool(sessionId, 'orchestrator_read', { resource })).rejects.toThrow('belongs to the main Session')
  }
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}` })).toMatchObject({ ticket_id: ticket.id })
  type Registered = { description: string; parameters: { properties: { resource: { description: string } } } }
  const registered = h.tools.get(sessionId)!.get('orchestrator_read') as unknown as Registered
  const offered = registered.description + registered.parameters.properties.resource.description
  for (const { name, executor } of RESOURCES) expect(offered.includes(`${name}:`), name).toBe(!!executor)
  expect(offered).not.toMatch(/preview/i)
})

it('answers every routing tool in one shape: the decision it recorded, why, and the ticket card', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const card = expect.objectContaining({ ticket_id: ticket.id })
  const run = (name: string, args: unknown) => h.runTool(h.runtime.masterId, name, args)
  const route = async (item: Record<string, unknown>) => ((await run('orchestrator_route', { decisions: [item] })).results as unknown[])[0]
  const other = feishu('3', '@bot 顺便看看这个')
  h.runtime.receive(other); await h.runtime.idle()
  expect(await route({ kind: 'attach', ticket_id: ticket.id, trigger_id: other.id })).toEqual({ trigger_id: other.id, kind: 'attach',
    reason: expect.any(String), ticket: card })
  const status = await run('orchestrator_ticket_request_status', { ticket_id: ticket.id })
  expect(status).toEqual({ reason: 'The worker is not waiting; nothing was sent', ticket: card })
  await h.runTool(sessionId, 'orchestrator_report', { state: 'failed', summary: 'The build broke.' })
  expect(await run('orchestrator_ticket_retry', { ticket_id: ticket.id })).toEqual({ reason: 'Started a new assignment', ticket: card })
  // Ignoring still answers a message that did not address the agent; one that did is accepted instead, and the test below
  // covers that path. An unaddressed candidate is decided from its card, which the reason records.
  const chatter = feishu('4', '谢谢', { mentions: [] })
  h.runtime.receive(chatter); await h.runtime.idle()
  expect(await route({ kind: 'ignore', trigger_id: chatter.id, reason: 'thanks' })).toEqual({ trigger_id: chatter.id, kind: 'ignore', decision: 'ignore',
    reason: 'Ignored from its card, without a rule assessment; thanks' })
  // A stop needs the person's stop message, which the gate judges; the ticket keeps the reason given.
  await expect(run('orchestrator_route', { decisions: [{ kind: 'stop', ticket_id: ticket.id, reason: 'Not needed after all' }] })).rejects.toThrow()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  const request = feishu('5', '@bot 不用修了')
  h.runtime.receive(request); await h.runtime.idle()
  const stopped = await route({ kind: 'stop', ticket_id: ticket.id, trigger_id: request.id, reason: 'Not needed after all' }) as { ticket: { state: string } }
  const ended = expect.objectContaining({ by: 'human', reason: 'Not needed after all' })
  expect(stopped).toEqual({ trigger_id: request.id, kind: 'stop', decision: 'stop', reason: 'Not needed after all',
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'stopped', ended }) })
  expect(TICKET_STATES).toContain(stopped.ticket.state)
})

it('routes several triggers in one call, in order, and answers a refused or failed item without undoing the others', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // The ignored item is unaddressed on purpose: an addressed message is a request, which the ignore branch accepts instead.
  const thanks = feishu('2', '谢谢', { mentions: [] }), request = feishu('3', '@bot 另一个问题'), other = feishu('4', '@bot 顺便看看这个'), more = feishu('6', '@bot 还有这个')
  for (const trigger of [thanks, request, other, more]) h.runtime.receive(trigger)
  await h.runtime.idle()
  // One attach fails unexpectedly, as a busy database would.
  const attach = h.runtime.engine.attach.bind(h.runtime.engine)
  vi.spyOn(h.runtime.engine, 'attach').mockImplementation((ticketId, triggerId, note) => {
    if (triggerId === more.id) throw new Error('database is locked')
    return attach(ticketId, triggerId, note)
  })
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    // A stop without its ticket is refused, alone.
    { kind: 'stop', trigger_id: request.id },
    { kind: 'accept', trigger_id: request.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' },
    { kind: 'attach', trigger_id: other.id, ticket_id: 'no-such-ticket' },
    { kind: 'attach', trigger_id: more.id, ticket_id: ticket.id },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; Thanks only.' },
    { trigger_id: request.id, kind: 'stop', refused: 'stop needs ticket_id' },
    expect.objectContaining({ trigger_id: request.id, kind: 'accept', decision: 'accept', ticket: expect.objectContaining({ title: 'Other' }) }),
    { trigger_id: other.id, kind: 'attach', refused: 'Unknown ticket' },
    // An unexpected failure recorded nothing, which the item may be sent again for.
    { trigger_id: more.id, kind: 'attach', refused: 'Not recorded: database is locked; retry this item' },
  ])
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
})

it('refuses alone an item that lacks a field its kind needs or breaks a field\'s limit, naming the field, and ignores unused fields', async () => {
  // The last item is unaddressed on purpose: it must reach the ignore branch, which accepts an addressed message instead.
  const triggers = ['2', '3', '4', '5'].map(id => feishu(id, `@bot 请求 ${id}`)).concat(feishu('6', '请求 6', { mentions: [] }))
  for (const trigger of triggers) h.runtime.receive(trigger)
  await h.runtime.idle()
  const [a, b, c, d, e] = triggers.map(trigger => trigger.id) as [string, string, string, string, string]
  const accept = { kind: 'accept', title: 'Fix', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: a },
    { ...accept, trigger_id: b, worktree_name: 'one-two-three-four-five' },
    { ...accept, trigger_id: c, worktree_name: 'fix-c', note: words(NOTE_WORDS + 1) },
    { ...accept, trigger_id: d, worktree_name: 'fix-d', title: '' },
    // Fields of another kind, null or not, are left unread.
    { kind: 'ignore', trigger_id: e, reason: 'chat', ticket_id: null, title: null, note: null },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: a, kind: 'accept', refused: 'accept needs worktree_name' },
    { trigger_id: b, kind: 'accept', refused: expect.stringMatching(/^worktree_name: /) },
    { trigger_id: c, kind: 'accept', refused: expect.stringMatching(new RegExp(`^note: .*${NOTE_WORDS} words`)) },
    { trigger_id: d, kind: 'accept', refused: 'accept needs title' },
    { trigger_id: e, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; chat' },
  ])
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('decides a candidate\'s batch with its card\'s trigger: a second accept keeps the first, and no other decision contradicts it', async () => {
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  h.runtime.receive(first); h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accept = { kind: 'accept', worktree_name: 'retitle', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: first.id, title: 'Retitle' },
    { ...accept, trigger_id: second.id, title: 'Another title' },
    { kind: 'ignore', trigger_id: second.id, reason: 'chat' },
  ] }) as { results: { ticket?: { ticket_id: string } }[] }
  const ticketId = results[0]!.ticket!.ticket_id
  expect(results).toEqual([
    expect.objectContaining({ trigger_id: first.id, decision: 'accept' }),
    expect.objectContaining({ trigger_id: second.id, decision: 'accept', reason: `Already accepted as ${ticketId}; title and acknowledgement unchanged` }),
    { trigger_id: second.id, kind: 'ignore', refused: `Decided in this call with ${first.id}, whose Decision took its batch` },
  ])
  expect(h.runtime.store.tickets.get(ticketId)!.title).toBe('Retitle')
})

it('states each routing field\'s limit in its description, which the schema leaves to the item\'s check', () => {
  type Schema = { parameters: { properties: { decisions: { items: { properties: Record<string, { description?: string }> } } } } }
  const fields = (h.tools.get(h.runtime.masterId)!.get('orchestrator_route') as unknown as Schema).parameters.properties.decisions.items.properties
  const limits: Record<string, string[]> = { title: ['200 characters'], worktree_name: ['kebab-case', '32 characters'],
    acknowledgement: [`${IM_WORDS} words`], note: [`${NOTE_WORDS} words`, 'Never add implementation instructions'], reason: ['500 characters'] }
  for (const [field, phrases] of Object.entries(limits)) for (const phrase of phrases) expect(fields[field]!.description, field).toContain(phrase)
})

it('stops one follow-up for each ticket it reached, in one call', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('3', '@bot 另一件事'))
  // The second ticket follows the first's thread too, so a person's stop there reaches both.
  h.runtime.engine.bindThread(two.ticket.id, { source: 'feishu', id: `${CHAT}:om_1` }, false)
  const stop = feishu('7', '都先停一下', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(stop); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'stop', trigger_id: stop.id, ticket_id: one.ticket.id }, { kind: 'stop', trigger_id: stop.id, ticket_id: two.ticket.id }] }) as
    { results: Record<string, unknown>[] }
  expect(results.map(result => result.decision)).toEqual(['stop', 'stop'])
  expect([one, two].map(item => h.runtime.store.tickets.get(item.ticket.id)!.ended?.outcome)).toEqual(['stopped', 'stopped'])
})

it('ignores proactive candidates from their cards beside other decisions, marked so, and leaves accepting one to an assessment', async () => {
  // Both ignored messages are unaddressed: an addressed message is a request, which the ignore branch accepts instead. A card
  // ignore records the reason given after the marker that no rule assessment was made.
  const chat = feishu('2', '中午吃什么', { mentions: [] }), thanks = feishu('3', '谢谢', { mentions: [] }), proposal = feishu('4', '把标题改短一点', { mentions: [] })
  for (const trigger of [chat, thanks, proposal]) h.runtime.receive(trigger)
  await h.runtime.pump(); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: chat.id, reason: 'Lunch chat.' },
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    { kind: 'accept', trigger_id: proposal.id, title: 'Shorter title', worktree_name: 'short-title', acknowledgement: '收到。' },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: chat.id, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; Lunch chat.' },
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; Thanks only.' },
    { trigger_id: proposal.id, kind: 'accept', refused: expect.stringContaining('assess proactive candidates with orchestrator_eval') },
  ])
})

it('accepts a message that addressed the agent even when routing chose ignore, and reports the accept it ran instead', async () => {
  // A person who mentions the agent asks for something, so an ignore cannot drop it: a repeated progress question with no
  // matching rule still becomes a ticket, and the result says the code accepted it rather than the model.
  const chinese = feishu('7', '@陈凯 帮我看一下热搜轻参与这个会话的进度'), english = feishu('8', '@bot check the cache warmth for me')
  for (const trigger of [chinese, english]) h.runtime.receive(trigger)
  await h.runtime.idle()
  const ignored = await h.route({ kind: 'ignore', trigger_id: chinese.id, reason: 'Repeated progress question; no copy or visual rule matched.' })
  expect(ignored).toMatchObject({ kind: 'ignore', decision: 'accept', acceptedAddressed: true,
    reason: 'Explicit request from an allowed sender routed by the orchestrator' })
  const ticket = h.runtime.store.tickets.get((ignored.ticket as { ticket_id: string }).ticket_id)!
  // The title is the request's own first line without the mention that addressed the agent, and its worktree name is derived
  // from the trigger so the ignore path needs no model-supplied name.
  expect(ticket.title).toBe('帮我看一下热搜轻参与这个会话的进度')
  expect(ticket.execution!.name).toMatch(/^work-[0-9a-f]{6}/)
  expect(ticket.mandate).toMatchObject({ strength: 'explicit', basis: { addressed: 'mention' } })
  // The recorded Decision says the accept came from this fallback, not from the model's own choice.
  expect(h.runtime.store.decisions.get(ticket.decisionId)!.audit).toEqual({ acceptedAddressed: true })
  await h.runtime.idle()
  expect(h.runtime.store.replyStatus(key('ack', chinese.id))).toBe('sent')
  // The acknowledgement names the request, so the person reads what was taken on rather than a generic promise.
  expect(markdowns()).toContain('收到：帮我看一下热搜轻参与这个会话的进度')
  // Ignoring it again finds the ticket the first call created, as any replayed accept does, and says how it differs.
  expect(await h.route({ kind: 'ignore', trigger_id: chinese.id, reason: 'again' })).toMatchObject({ decision: 'accept', acceptedAddressed: true,
    reason: `Already accepted as ${ticket.id}; title and acknowledgement unchanged`, ticket: { ticket_id: ticket.id } })
  expect(await h.route({ kind: 'ignore', trigger_id: english.id, reason: 'Not needed.' })).toMatchObject({ decision: 'accept', acceptedAddressed: true })
  expect(markdowns()).toContain('Received: check the cache warmth for me')
  // A replay decides the Trigger for the rest of the call, as a fresh accept does, so a later item cannot ignore it again.
  const twice = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: chinese.id, reason: 'again' }, { kind: 'ignore', trigger_id: chinese.id, reason: 'once more' }] }) as
    { results: Record<string, unknown>[] }
  expect(twice.results).toEqual([
    expect.objectContaining({ trigger_id: chinese.id, acceptedAddressed: true }),
    { trigger_id: chinese.id, kind: 'ignore', refused: `Decided in this call with ${chinese.id}, whose Decision took its batch` },
  ])
  // A model-chosen accept marks nothing: the route decided it, not this fallback.
  const chosen = feishu('9', '@bot 再加一个按钮')
  h.runtime.receive(chosen); await h.runtime.idle()
  expect(await h.route({ kind: 'accept', trigger_id: chosen.id, title: 'Add a button', worktree_name: 'add-button', acknowledgement: '收到。' }))
    .not.toHaveProperty('acceptedAddressed')
})

it('refuses an addressed message it cannot turn into a ticket, saying the message addressed the agent', async () => {
  // The sender left the Source's list after the message arrived, so the gate refuses it when the accept runs: the reason says
  // why no ticket was created instead of reporting an ignore that never happened.
  const gone = feishu('9', '@bot 帮我看一下缓存', { sender_id: 'ou_guest' })
  h.runtime.store.triggers.save(gone)
  const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route',
    { decisions: [{ kind: 'ignore', trigger_id: gone.id, reason: 'Not needed.' }] }) as { results: Record<string, unknown>[] }
  expect(results[0]).toEqual({ trigger_id: gone.id, kind: 'ignore',
    refused: 'It addressed the agent, so it is a request, but no ticket was created: Trigger is not admissible: not_a_member' })
})

it('still ignores a message a bot addressed to the agent, because only a person asks', async () => {
  // `addressed` is orthogonal to `human`: a listed bot's mention is an inferred candidate the rules decide, so it must stay
  // ignorable. Only a person's mention states a request that an ignore may not drop.
  const seeded = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...seeded,
    sources: { ...seeded.sources, feishu: { enabled: true, config: { ...seeded.sources.feishu!.config, otherChats: 'mentions' } } },
    policy: { ...seeded.policy, sources: { ...seeded.policy.sources, feishu: { ...seeded.policy.sources.feishu!, bots: [{ id: 'cli_ci', name: 'CI' }] } } } })
  const bot = feishu('5', '@bot 部署完成', { sender_type: 'bot', sender_id: 'cli_ci' })
  h.runtime.receive(bot); await h.runtime.idle()
  expect(await h.route({ kind: 'ignore', trigger_id: bot.id, reason: 'CI status.' })).toMatchObject({ decision: 'ignore',
    reason: 'Ignored from its card, without a rule assessment; CI status.' })
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('leaves an addressed message ignorable when the Source lists its sender as a bot, whatever it says about the sender', async () => {
  // A Source that cannot report a sender type marks robots as people (the DingTalk Stream callback, docs/008), so the bot
  // list, not `human`, must decide whether the sender could have asked for anything. Only `(cli|ou)_…` ids fit that list,
  // so this lists a person's id to reach the condition the guard tests.
  const seeded = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...seeded, policy: { ...seeded.policy,
    sources: { ...seeded.policy.sources, feishu: { ...seeded.policy.sources.feishu!, bots: [{ id: 'ou_alice', name: 'Alice bot' }] } } } })
  const trigger = feishu('19', '@bot 部署完成')
  h.runtime.receive(trigger); await h.runtime.idle()
  expect(await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'A bot status.' })).toMatchObject({ decision: 'ignore' })
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('answers an addressed message that holds no words without creating a ticket', async () => {
  // A transport hands over a mention whose body is blank or missing (the history and topic reads return "" for a message
  // without one), and a ticket with no title would be unreadable in every list. It is decided as ignored instead, and the
  // person still gets an answer rather than silence.
  const blank = feishu('20', '   '), empty = feishu('23', '')
  for (const trigger of [blank, empty]) h.runtime.receive(trigger)
  await h.runtime.idle()
  for (const trigger of [blank, empty]) {
    expect(await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'No words.' })).toMatchObject({ decision: 'ignore',
      reason: 'The message held no words, so it asked for nothing' })
  }
  // The Decision carries its own code, so a review can tell this ignore from one the model chose.
  expect(h.runtime.store.decisions.byThread(`feishu:${CHAT}:om_20`).at(-1)!.reason).toEqual([{ code: 'noWords' }])
  await h.runtime.idle()
  expect(h.runtime.store.tickets.list()).toEqual([])
  for (const trigger of [blank, empty]) expect(h.runtime.store.replyStatus(key('decline', trigger.id))).toBe('sent')
  expect(markdowns()).toContain('This message is only a mention, with nothing to act on.')
})

it('says in the log when a listed bot keeps its own mention ignorable', async () => {
  // A person's id typed into the bots list would make that person's requests silently ignorable, and nothing else about the
  // message would reveal it, so the skip is reported.
  const seeded = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...seeded, policy: { ...seeded.policy,
    sources: { ...seeded.policy.sources, feishu: { ...seeded.policy.sources.feishu!, bots: [{ id: 'ou_alice', name: 'Alice bot' }] } } } })
  const warn = vi.spyOn(h.ctx.logger, 'warn')
  const trigger = feishu('19', '@bot 部署完成')
  h.runtime.receive(trigger); await h.runtime.idle()
  expect(await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'A bot status.' })).toMatchObject({ decision: 'ignore' })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('remove that entry from this Source\'s bots if the sender is a person'),
    trigger.id, trigger.actor.id, trigger.source, 'Alice bot')
  // A bots row without a name is reported by its id, so the warning still points at the entry to remove.
  const renamed = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...renamed, policy: { ...renamed.policy,
    sources: { ...renamed.policy.sources, feishu: { ...renamed.policy.sources.feishu!, bots: [{ id: 'ou_alice' }] } } } })
  const nameless = feishu('27', '@bot 部署完成')
  h.runtime.receive(nameless); await h.runtime.idle()
  await h.route({ kind: 'ignore', trigger_id: nameless.id, reason: 'A bot status.' })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('remove that entry'), nameless.id, nameless.actor.id, nameless.source, 'ou_alice')
})

it('titles an accepted addressed message by its own first line without the mention, and keeps that line when only a mention is left', async () => {
  const cases: [id: string, text: string, title: string][] = [
    // A mention markup the Source may hand over, and the rest of the message never joins the title.
    ['10', '<@ou_bot> 把副标题改成“浏览网页”\n第二行不进入标题', '把副标题改成“浏览网页”'],
    // An address inside a word is part of the message, not a mention.
    ['11', '@bot 发邮件给 a@b.com 说明一下', '发邮件给 a@b.com 说明一下'],
    // A mention alone on the first line leaves the request on the next one, which names the ticket instead.
    ['12', '@bot\n帮我把副标题改成浏览网页', '帮我把副标题改成浏览网页'],
    // The rule is the first non-empty line, not the first line of words: a punctuation-only line names the ticket.
    ['21', '@bot\n？？\n真正的请求', '？？'],
    // A message that is only a mention keeps its text, so the ticket never holds an empty title, also when a blank
    // first line precedes the mention.
    ['13', '@bot', '@bot'],
    ['14', '<@ou_member>', '<@ou_member>'],
    ['17', '\n@bot', '@bot'],
  ]
  for (const [id, text, title] of cases) {
    const trigger = feishu(id, text)
    h.runtime.receive(trigger); await h.runtime.idle()
    const result = await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'Mention only.' })
    expect(h.runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!.title, text).toBe(title)
  }
})

it('keeps the acknowledgement of a long addressed request within the IM word limit, so it still delivers', async () => {
  // Every outbound message is checked against IM_WORDS, so an acknowledgement that quotes a 200-character title would fail
  // its delivery on every retry and end in an error. The quoted request is cut to the budget instead.
  const request = '把商品卡的副标题改成更适合移动端展示的短文案'.repeat(11)
  const trigger = feishu('15', `@bot ${request}`)
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'A long request.' })
  expect(h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.title).toHaveLength(200)
  await h.runtime.idle()
  expect(h.runtime.store.replyStatus(key('ack', trigger.id))).toBe('sent')
  const acknowledgement = markdowns().find(text => text.startsWith('收到：')) ?? ''
  expect(wordCount(acknowledgement)).toBeLessThanOrEqual(IM_WORDS)
  // The cut says so rather than ending mid-sentence.
  expect(acknowledgement.endsWith('…')).toBe(true)
  // The budget is spent, not reserved: the quote holds the most glyphs that still fit, so moving the limit from inclusive
  // to exclusive shortens it. Asserting the whole length, not the word count, keeps this independent of how one Node
  // version's segmentation counts this exact string.
  const title = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.title
  expect(quoted(acknowledgement)).toBe(quotable(title))
})

it('quotes past a segmentation dip, where a longer text counts fewer words', async () => {
  // `我会` segments as two words and `我会去` as one, so a quote that stopped at the first length that no longer fits would
  // give up glyphs it could still hold.
  const trigger = feishu('22', `@bot ${'改'.repeat(98)}我会去${'改'.repeat(120)}`)
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'A long title.' })
  await h.runtime.idle()
  const acknowledgement = markdowns().find(text => text.startsWith('收到：')) ?? ''
  expect(wordCount(acknowledgement)).toBeLessThanOrEqual(IM_WORDS)
  const title = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.title
  expect(quoted(acknowledgement)).toBe(quotable(title))
})

it('keeps an acknowledgement that lands exactly on the word limit whole', async () => {
  // `我们` counts one word per two glyphs, so 99 of them fill the limit exactly with the prefix. The early return must keep
  // the whole title: moving its `<=` to `<` would cut this acknowledgement and append an ellipsis although nothing is over.
  const title = '我们'.repeat(99)
  const trigger = feishu('26', `@bot ${title}`)
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'A long title.' })
  expect(h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.title).toBe(title)
  await h.runtime.idle()
  const acknowledgement = markdowns().find(text => text.startsWith('收到：')) ?? ''
  expect(acknowledgement).toBe(`收到：${title}`)
  expect(wordCount(acknowledgement)).toBe(IM_WORDS)
  // The property behind the limit: one more glyph would exceed it.
  expect(wordCount(`收到：${title}我`)).toBeGreaterThan(IM_WORDS)
})

it('ignores a message a Source reports as a person when the Source lists it as a bot, at inferred admission', async () => {
  // The DingTalk Stream callback reports every sender as a person, so an operator declares a robot in `bots` instead. Where
  // the chat admits unlisted addressed senders as inferred candidates, the fallback leaves that message to the rules; without
  // the `bots` check it would accept, and that accept would be refused as not explicit.
  const seeded = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...seeded,
    sources: { ...seeded.sources, feishu: { enabled: true, config: { ...seeded.sources.feishu!.config, chats: [{ chatId: CHAT, listen: 'mentions' }] } } },
    policy: { ...seeded.policy, sources: { ...seeded.policy.sources, feishu: { ...seeded.policy.sources.feishu!,
      bots: [{ id: 'cli_ci', name: 'CI' }], admission: { [CHAT]: { unlistedAddressed: 'inferred' } } } } } })
  const robot = feishu('24', '@bot 部署完成', { sender_id: 'cli_ci' })
  h.runtime.receive(robot); await h.runtime.idle()
  expect(await h.route({ kind: 'ignore', trigger_id: robot.id, reason: 'Deployment notice.' })).toMatchObject({ decision: 'ignore' })
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('finds a listed bot by any id its sender is known by, as the people list does', async () => {
  // A bot row accepts any id without spaces, so an operator may type one the transport reports only among the aliases. Read by
  // `actor.id` alone the guard misses it, accepts the message, and the configuration silently does nothing.
  const seeded = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...seeded, policy: { ...seeded.policy, sources: { ...seeded.policy.sources,
    feishu: { ...seeded.policy.sources.feishu!, allowed: [{ id: 'staff_1', name: 'Ops' }], bots: [{ id: 'cli_ci', name: 'CI' }] } } } })
  const trigger = feishu('25', '@bot 部署完成', { sender_id: 'staff_1' })
  h.runtime.store.triggers.save({ ...trigger, meta: { ...trigger.meta, actorIds: ['staff_1', 'cli_ci'] } })
  expect(await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'Deployment notice.' })).toMatchObject({ decision: 'ignore' })
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('answers in the language of the message', async () => {
  const chinese = feishu('30', '@bot 把副标题改成浏览网页'), english = feishu('32', '@bot shorten the subtitle')
  for (const trigger of [chinese, english]) h.runtime.receive(trigger)
  await h.runtime.idle()
  for (const trigger of [chinese, english]) await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'Copy change.' })
  await h.runtime.idle()
  expect(markdowns()).toContain('收到：把副标题改成浏览网页')
  expect(markdowns()).toContain('Received: shorten the subtitle')
})

it('answers a message with no words in the language the conversation last used', async () => {
  // A message with no text carries no language, so the newest person's message before it on the same Thread decides, and a
  // Thread with no such history falls back to English.
  h.runtime.store.triggers.save(feishu('34', '@bot 帮我看一下热搜轻参与的进度'))
  const continued = feishu('35', '   ', { root_id: 'om_34' }), alone = feishu('36', '   ')
  for (const trigger of [continued, alone]) h.runtime.receive(trigger)
  await h.runtime.idle()
  for (const trigger of [continued, alone]) await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'No words.' })
  await h.runtime.idle()
  expect(h.runtime.store.replyStatus(key('decline', continued.id))).toBe('sent')
  expect(markdowns()).toContain('这条消息只有 @ 提及，没有可执行的内容。')
  expect(h.runtime.store.replyStatus(key('decline', alone.id))).toBe('sent')
  expect(markdowns()).toContain('This message is only a mention, with nothing to act on.')
})

it('answers a top-level mention in English, because its Thread holds no language yet', async () => {
  // A mention that opens its own Thread has nothing before it to read a language from, and its own text carries none.
  const trigger = feishu('40', '@bot')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'Mention only.' })
  expect(h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.title).toBe('@bot')
  await h.runtime.idle()
  expect(markdowns()).toContain('Received: @bot')
})

it('finds the conversation language behind messages that carry no words', async () => {
  // Bots and messages without words beside the request must not hide it: the lookup asks the Store for the newest person's
  // message with words on the Thread, however many wordless messages followed it.
  h.runtime.store.triggers.save(feishu('41', '@bot 帮我看一下热搜轻参与的进度', { root_id: undefined }))
  for (let index = 0; index < 55; index++) h.runtime.store.triggers.save(feishu(String(42_000 + index), '', { root_id: 'om_41' }))
  const blank = feishu('70000', '   ', { root_id: 'om_41' })
  h.runtime.receive(blank); await h.runtime.idle()
  expect(await h.route({ kind: 'ignore', trigger_id: blank.id, reason: 'No words.' })).toMatchObject({ decision: 'ignore' })
  await h.runtime.idle()
  expect(markdowns()).toContain('这条消息只有 @ 提及，没有可执行的内容。')
})

it('removes the mention that addressed the agent from the title, and keeps another person\'s mention', async () => {
  // Only the address is the agent's mention. A mention later in the message names someone it is about, so dropping it would
  // change what the request says.
  const trigger = feishu('37', '@bot 看 @张三 的 PR 是不是合了')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'Ask about a PR.' })
  expect(h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.title).toBe('看 @张三 的 PR 是不是合了')
  await h.runtime.idle()
  expect(markdowns()).toContain('收到：看 @张三 的 PR 是不是合了')
  // Only the first mention is the address, without judging whose it is: two at the start keep the second in the title.
  const both = feishu('71', '@张三 @bot 都在开头')
  h.runtime.receive(both); await h.runtime.idle()
  const kept = await h.route({ kind: 'ignore', trigger_id: both.id, reason: 'Two mentions.' })
  expect(h.runtime.store.tickets.get((kept.ticket as { ticket_id: string }).ticket_id)!.title).toBe('@bot 都在开头')
})

it('cuts an over-long title without leaving half a surrogate pair', async () => {
  // The emoji starts at code unit 199, so a plain 200-unit cut would keep only its high surrogate and render as U+FFFD.
  const trigger = feishu('16', `@bot ${'a'.repeat(199)}😀 tail`)
  h.runtime.receive(trigger); await h.runtime.idle()
  const accepted = await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'A long title.' })
  const title = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.title
  expect(title).toBe('a'.repeat(199))
  expect(title).not.toMatch(/[\uD800-\uDBFF]$/)
})

it('returns where a reply stands: sent, or dropped when its conversation can no longer receive it', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: 'Done.' })
  const reply = (text: string) => h.runTool(h.runtime.masterId, 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text })
  expect(await reply('修好了。')).toEqual({ status: 'sent' })
  vi.mocked(Commands.prototype.lark).mockRejectedValue(new CliError('the message was withdrawn', 230011))
  expect(await reply('修好了，请看 PR。')).toEqual({ status: 'dropped' })
})

it('checks an acknowledgement against the IM word limit, not a character count', async () => {
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accept = (acknowledgement: string) => h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-regression', acknowledgement })
  await expect(accept(words(IM_WORDS + 1))).rejects.toThrow(`at most ${IM_WORDS} words`)
  expect(await accept(words(IM_WORDS))).toMatchObject({ decision: 'accept', ticket: { title: 'Fix' } })
})

it('saves a settings block by name, a Source\'s block with the Source\'s id', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const github = { config: h.runtime.store.settings().sources.github!.config, revision: h.runtime.store.blockRevision('source:github') }
  const off = { enabled: false, config: github.config }
  await expect(save({ block: 'source', value: off, revision: github.revision })).rejects.toThrow('source names the Source')
  await expect(save({ block: 'source:github', value: off, revision: github.revision })).rejects.toThrow()
  expect(await save({ block: 'source', source: 'github', value: off, revision: github.revision })).toMatchObject({ saved: true })
  expect(h.runtime.store.settings().sources.github?.enabled).toBe(false)
  expect(await save({ block: 'pause', value: { paused: true }, revision: 0 })).toEqual({ paused: true })
})

it('previews a prompt configuration without saving it, and saves one only against the revision it edits', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', args)
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  const preview = await save({ config, preview: true }) as { previews: { role: string; read: string }[] }
  expect(preview.previews.map(item => item.role)).toEqual(['orchestrator', 'worker'])
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read(preview.previews[1]!.read, { offset, limit: 8000 }) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  expect(text).toContain('## Ticket scope\nFinish what was asked.')
  expect(h.runtime.prompts.current().revision).toBe(0)
  await expect(save({ config })).rejects.toThrow('baseRevision')
  expect(await save({ config, baseRevision: 0 })).toMatchObject({ revision: 1 })
})

it('releases the tools it registered for a Session once its agent is disposed, and leaves the other Sessions\' tools', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const worker = `worker-${ticket.id}`
  expect(h.tools.get(worker)!.size).toBeGreaterThan(0)
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect([h.tools.get(worker)!.size, h.tools.get(h.runtime.masterId)!.size > 0]).toEqual([0, true])
  // Releasing again, as at shutdown, finds nothing left of it.
  h.ctx.emit('agent/disposed', { agent: h.agents.get(worker) } as never)
  expect(h.tools.get(worker)!.size).toBe(0)
})

it('reads a thread by the key cards show: its label, tickets, latest decisions and triggers, newest first, also for its own worker', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const key = `feishu:${CHAT}:om_1`
  const threads = await read('threads') as { items: { thread: string; label: string; read: string }[] }
  expect(threads.items[0]).toMatchObject({ thread: key, label: '@bot 修一下回归', read: `thread/${key}` })
  const thread = await read(`thread/${key}`)
  expect(thread).toMatchObject({ thread: key, label: '@bot 修一下回归', tickets: [expect.objectContaining({ ticket_id: ticket.id })],
    decisions: [expect.objectContaining({ kind: 'accept', ticket_id: ticket.id })], items: [expect.objectContaining({ trigger_id: trigger.id, read: `trigger/${trigger.id}` })],
    next_offset: null })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `thread/${key}` })).toMatchObject({ thread: key })
  const elsewhere = feishu('5', '@bot 别的事', { chat_id: 'oc_other' })
  h.runtime.store.triggers.save(elsewhere)
  h.runtime.store.threads.save({ key: `feishu:oc_other:om_5`, ref: { source: 'feishu', id: 'oc_other:om_5' }, createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} })
  await expect(h.runTool(sessionId, 'orchestrator_read', { resource: 'thread/feishu:oc_other:om_5' })).rejects.toThrow('Unknown or inaccessible thread')
})

it('reads a ticket with the ids it is tied to, its reports by assignment, and its assignments and inputs a page at a time, each by the name its line gives or by its id', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const stored = h.runtime.store.tickets.get(ticket.id)!
  const at = (n: number) => `2026-10-05T00:${String(n).padStart(2, '0')}:00.000Z`
  const report = (n: number) => ({ state: 'progress' as const, summary: `Report ${n}: ${'checked the config and the build. '.repeat(46)}`.slice(0, 1500), at: at(n) })
  const assignments = [1, 2, 3, 4, 5, 6, 7].map(n => ({ ...stored.assignments[0]!, id: `a${n}`, state: n < 7 ? 'ended' as const : 'running' as const, report: report(n), createdAt: at(n) }))
  const inputs = Array.from({ length: 24 }, (_, n) => n === 23 ? { id: 'text:long', kind: 'text' as const, text: `Note: ${'check the margin on mobile as well. '.repeat(4)}`, at: at(n) }
    : n % 2 ? { id: `text:${n}`, kind: 'text' as const, text: `Note ${n}: check the margin.`, at: at(n) }
    : { id: `trigger:${n}`, kind: 'trigger' as const, triggerId: `trigger-${n}`, at: at(n) })
  h.runtime.store.tickets.save({ ...stored, assignments, inputs: [...stored.inputs, ...inputs] })
  type Page = { items: { read?: string; report: { read: string } }[]; next_resource?: string; next_offset?: number }
  const details = await read(`ticket/${ticket.id}`) as { inputs: Page; assignments: Page }
  expect(details).toMatchObject({ trigger_id: ticket.origin.triggerId, decision_id: ticket.decisionId, threads: [{ thread: `feishu:${CHAT}:om_1` }],
    inputs: { next_resource: `ticket/${ticket.id}/inputs`, next_offset: 10 }, assignments: { next_resource: `ticket/${ticket.id}/assignments`, next_offset: 3 } })
  expect([details.inputs.items.length, details.assignments.items.length]).toEqual([10, 3])
  // The earlier assignments read on, so a worker reaches every report it continues from.
  const earlier = await read(details.assignments.next_resource!, { offset: details.assignments.next_offset! }) as Page
  expect([earlier.items.map(item => (item as { id?: string }).id), earlier.next_offset]).toEqual([['a4', 'a3', 'a2'], 6])
  expect(await read(details.assignments.next_resource!, { offset: 6 })).toEqual({ next_offset: null,
    items: [expect.objectContaining({ id: 'a1', report: expect.objectContaining({ read: `ticket/${ticket.id}/report/a1` }) })] })
  expect(await h.runTool(sessionId, 'orchestrator_read', { resource: `ticket/${ticket.id}/report/a1` })).toMatchObject({ text: report(1).summary })
  expect(JSON.stringify(details).length).toBeLessThan(3000)
  const page = await read(details.inputs.items[0]!.read!) as { text: string }
  expect(page.text).toContain('check the margin on mobile as well.')
  // An Input also reads by the id it has on the ticket.
  expect(await read(`ticket/${ticket.id}/input/text:long`)).toMatchObject({ text: page.text })
  expect(await read(`ticket/${ticket.id}/inputs`, { offset: 20 })).toMatchObject({ items: expect.objectContaining({ length: 4 }), next_offset: null })
  expect(await read(details.assignments.items[0]!.report.read)).toMatchObject({ text: report(7).summary.slice(0, 4000) })
  vi.mocked(h.controller.events).mockResolvedValueOnce({ records: [{ type: 'event', event: { type: 'assistant/message', seq: 0, time: 0,
    data: { message: { role: 'assistant', content: [{ type: 'text', text: `I fixed the margin. ${'Details. '.repeat(20)}` }] } } } }],
  hasMore: false, cursor: 0 } as never)
  const transcript = JSON.parse((await read(`ticket/${ticket.id}/transcript`) as { text: string }).text) as { preview: string; read: string }
  expect(transcript).toMatchObject({ preview: expect.stringMatching(/^I fixed the margin\./), read: `ticket/${ticket.id}/message/0` })
  expect(transcript.preview.length).toBeLessThanOrEqual(80)
})

it('stitches a transcript longer than one history page, so a message index stays its log position', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const said = (text: string, seq: number) => ({ type: 'event', event: { type: 'assistant/message', seq, time: 0,
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } } })
  // The newest page first, then the older one the exclusive cut asks for.
  vi.mocked(h.controller.events)
    .mockResolvedValueOnce({ records: [said('second', 4)], hasMore: true, cursor: 4 } as never)
    .mockResolvedValueOnce({ records: [said('first', 1)], hasMore: false, cursor: 1 } as never)
  const lines = (await read(`ticket/${ticket.id}/transcript`) as { text: string }).text.split('\n')
    .map(line => JSON.parse(line) as { preview: string; read: string })
  expect(lines.map(line => line.preview)).toEqual(['second', 'first'])
  expect(lines.map(line => line.read)).toEqual([`ticket/${ticket.id}/message/1`, `ticket/${ticket.id}/message/0`])
  // The older page is asked for below the oldest event already read, never for the same page again.
  expect(vi.mocked(h.controller.events).mock.calls[1]![0]).toMatchObject({ beforeSeq: 4 })
})

it('reads a trigger once with the message it replies to and the messages around it on its thread, without the CI runs', async () => {
  const at = (minute: number) => `2026-10-06T00:0${minute}:00.000Z`
  const message = (id: string, minute: number, overrides: Record<string, unknown> = {}) => ({ ...feishu(id, `message ${id}`, { root_id: 'om_root', ...overrides }), at: at(minute) })
  const ci = (id: string, minute: number) => ({ ...message(id, minute), source: 'github', human: false, text: '{"check":"build"}', meta: { ci: true } })
  const asked = message('asked', 1), replying = message('reply', 3, { parent_id: 'om_asked' })
  for (const item of [message('root', 0, { root_id: undefined }), asked, ci('ci-1', 2), replying, ci('ci-2', 4), message('later', 5)]) h.runtime.store.triggers.save(item)
  const page = await read(`trigger/${replying.id}`)
  expect(page).toMatchObject({ trigger_id: replying.id, replied_to: { trigger_id: asked.id, read: `trigger/${asked.id}` },
    around: { before: { trigger_id: asked.id }, after: { trigger_id: feishu('later', '').id } }, text: 'message reply' })
  // The page holds the text once, and no pointer to itself.
  expect(page).not.toHaveProperty('preview')
  expect(page).not.toHaveProperty('read')
})

const relaysOf = (kind: string) => h.relays(h.runtime.masterId).filter(item => item.kind === kind)
const notices = () => h.agents.get(h.runtime.masterId)!.inject.mock.calls
  .map(([message]) => JSON.parse(message.content.map(block => block.type === 'text' ? block.text : '').join('')) as Record<string, unknown>)

it('shows a candidate with its thread\'s tickets open first, the tickets it reached, those its text names, and a short next step', async () => {
  const first = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const a = first.ticket
  // Requests on its thread reach its worker, which hands back what is not its own; the main Session then routes them.
  const handBack = async (id: string) => {
    await h.runTool(first.sessionId, 'orchestrator_trigger_handback', { trigger_id: id, reason: 'Another change.' })
    await h.runtime.pump(); await h.runtime.idle()
  }
  const second = feishu('2', '@bot 另一个问题', { root_id: 'om_1' })
  h.runtime.receive(second); await h.runtime.idle()
  await handBack(second.id)
  const b = (await h.route({ kind: 'accept', trigger_id: second.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' })).ticket as
    { ticket_id: string }
  h.runtime.engine.stopTicket(b.ticket_id)
  // A follow-up reaches the live ticket without an Eval; handed back, its candidate shows where it went.
  const more = feishu('3', '@bot 还有按钮', { root_id: 'om_1' })
  h.runtime.receive(more); await h.runtime.idle()
  await handBack(more.id)
  const followup = relaysOf('candidate').at(-1)!
  expect((followup.related_tickets as { ticket_id: string }[]).map(card => card.ticket_id)).toEqual([a.id, b.ticket_id])
  expect(followup).toMatchObject({ tickets_total: 2, delivered_to: [a.id], thread: `feishu:${CHAT}:om_1` })
  expect(String(followup.next_action).length).toBeLessThanOrEqual(100)
  // A message elsewhere that names a pull request reads the tickets that follow it.
  const thread = { key: 'github:123', ref: { source: 'github', id: '123' }, createdAt: '', subscriptions: [a.id], correlated: [], pending: [], meta: {} }
  h.runtime.store.threads.save(thread)
  h.runtime.receive(feishu('4', '@bot 看看 #123 的进展')); await h.runtime.idle()
  expect(relaysOf('candidate').at(-1)).toMatchObject({ related_tickets: [], tickets_total: 0, referenced_tickets: [{ ticket_id: a.id }] })
})

it('relays a worker\'s report with its ticket card and the start of its summary, and a question with the card alone', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.runTool(sessionId, 'orchestrator_report', { state: 'progress', summary: 'Needs a decision.', human_action: 'Desktop too?' })
  await h.runtime.idle()
  expect(relaysOf('worker_attention').at(-1)).toEqual({ kind: 'worker_attention', state: 'progress', read: `ticket/${ticket.id}/result`,
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'person/answer', attention: expect.objectContaining({ question: 'Desktop too?' }) }) })
  const summary = 'Done. ' + 'Evidence. '.repeat(100)
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary, human_action: null })
  await h.runtime.idle()
  const report = relaysOf('worker_report').at(-1)!
  expect(report).toMatchObject({ ticket: { ticket_id: ticket.id, title: ticket.title }, trigger_id: trigger.id, state: 'ready', chars: summary.length,
    read: `ticket/${ticket.id}/result` })
  expect(String(report.summary)).toBe(summary.slice(0, 600))
  expect(report.ticket).not.toHaveProperty('preview')
  // The end of the ticket, which the ready report brought, comes with its card.
  expect(notices().at(-1)).toMatchObject({ ticket_ended: { ticket_id: ticket.id, state: 'completed' } })
})

it('tells the main Session of the settings, prompts, requeues and unsubscriptions others made, never of its own', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const evaluation = h.runtime.store.settings().eval
  await h.runtime.settings.save('eval', { ...evaluation, mode: 'observe' }, h.runtime.store.blockRevision('eval'), 'panel')
  await h.runtime.idle()
  expect(notices().at(-1)).toEqual({ settings_saved: 'eval', changed: ['eval.mode'], read: 'settings/eval' })
  const before = notices().length
  expect(await save({ block: 'eval', value: { ...evaluation, mode: 'auto' }, revision: h.runtime.store.blockRevision('eval') })).not.toHaveProperty('context_delivery')
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config, baseRevision: 0 })).not.toHaveProperty('context_delivery')
  await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // Unaddressed, so it is ignored and then requeued as this test needs; an addressed message would be accepted instead.
  const thanks = feishu('5', '谢谢', { mentions: [] })
  h.runtime.receive(thanks); await h.runtime.idle()
  await h.route({ kind: 'ignore', trigger_id: thanks.id, reason: 'thanks' })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_trigger_requeue', { trigger_id: thanks.id })).toEqual({ queued: true })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_thread_unsubscribe', { thread: `feishu:${CHAT}:om_1` })).toEqual({ removed: true, thread: `feishu:${CHAT}:om_1` })
  await h.runtime.idle()
  expect(notices().slice(before).filter(notice => !('ticket_ended' in notice))).toEqual([])
})

it('answers a policy sync with the counts and what changed, not the whole list', async () => {
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_bob', name: 'Bob' }], has_more: false })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_policy_sync', { source: 'feishu' })).toEqual({ source: 'feishu', allowed: 2, added: ['Bob'], removed: [] })
})

it('shows an Executor Session no id it cannot read: no Decision, no other ticket, no Trigger its ticket did not reach', async () => {
  const { ticket, trigger, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const another = feishu('2', '@bot 再修一个', { root_id: 'om_1' })
  h.runtime.receive(another); await h.runtime.idle()
  await h.runTool(sessionId, 'orchestrator_trigger_handback', { trigger_id: another.id, reason: 'Another fix.' })
  const other = await h.acceptedTicket(another)
  const worker = (resource: string) => h.runTool(sessionId, 'orchestrator_read', { resource })
  const thread = await worker(`thread/feishu:${CHAT}:om_1`)
  expect(thread).not.toHaveProperty('tickets')
  expect(thread).not.toHaveProperty('decisions')
  for (const page of [thread, await worker(`ticket/${ticket.id}`), await worker(`trigger/${trigger.id}`)]) {
    const shown = JSON.stringify(page)
    expect(shown).not.toContain(ticket.decisionId)
    expect(shown).not.toContain(other.ticket.id)
  }
  expect(await read(`thread/feishu:${CHAT}:om_1`)).toMatchObject({ tickets: expect.arrayContaining([expect.objectContaining({ ticket_id: other.ticket.id })]),
    decisions: expect.arrayContaining([expect.objectContaining({ decision_id: ticket.decisionId })]) })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ decision_id: ticket.decisionId })
})

it('marks the threads a worker follows for context apart from those a Source bound its ticket to', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '12' }, true)
  await h.runTool(sessionId, 'orchestrator_thread_follow', { thread: 'github:9', reason: 'The Issue it fixes.' })
  const { threads } = await read(`ticket/${ticket.id}`) as { threads: { thread: string }[] }
  expect(threads).toEqual(expect.arrayContaining([{ thread: `feishu:${CHAT}:om_1` }, { thread: 'github:12', bound: true }, { thread: 'github:9', context: true }]))
  expect(threads).toHaveLength(3)
})

it('gives a worker the other messages of the request its ticket was accepted from, in its first message and on its ticket', async () => {
  // Pause while receiving two messages so they are evaluated as a single batch.
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  await h.runtime.receive(first); await h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: second.id, title: 'Retitle', worktree_name: 'retitle', acknowledgement: '收到。' })
  await h.runtime.idle()
  const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
  const other = ticket.origin.triggerIds.find(id => id !== ticket.origin.triggerId)!
  expect(ticket.origin.triggerIds).toHaveLength(2)
  const message = h.relays(`worker-${ticket.id}`)[0]!
  expect(message.batch).toEqual([expect.objectContaining({ trigger_id: other, preview: expect.any(String), read: `trigger/${other}` })])
  const page = await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `ticket/${ticket.id}` })
  expect(page).toMatchObject({ batch: [{ trigger_id: other, read: `trigger/${other}` }] })
  expect(await h.runTool(`worker-${ticket.id}`, 'orchestrator_read', { resource: `trigger/${other}` })).toMatchObject({ trigger_id: other })
})
