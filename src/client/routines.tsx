/** DingTalk automation: the rules saved as `executor.routines[]`, their editor cards, and the recorded runs. */
import { Fragment, useId, useState, type FormEvent } from 'react'
import { ApiError, usePoll, type Settings } from './api.ts'
import { Button, Icon, Input, Switch, Tag, type TagTone } from './controls.tsx'
import { SaveBar, useDraft } from './draft.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { Field, Fields, numberOf, useSettings } from './settings-kit.tsx'
import type { T } from './text.ts'
import { Hint, Section, When } from './widgets.tsx'
import { routinePatternProblem } from '../infra/text.ts'
import { LIMITS } from '../limits.ts'

/**
 * One automation rule, as the Executor settings keep it under `executor.routines[]`.
 *
 * This is the settings' own type rather than a hand-written twin: the block the page saves back must be exactly the
 * shape the server serves, and two declarations of it drift into incompatible intersections.
 */
export type Routine = Settings['executor']['routines'][number]
/** One recorded run of a rule, as `GET routines/runs` reports it. An unrecognized state reads as its own code. */
export interface RoutineRun {
  id: string
  routine: string
  state: string
  startedAt: string
  summary?: string | undefined
  /** Why a failed run failed; a run without one has nothing to expand. */
  error?: string | undefined
}
/** The Executor block these cards edit: the rest of the block is saved back unchanged. */
type RoutineBlock = Settings['executor']
const routinesOf = (value: Settings['executor']): Routine[] => value.routines ?? []
const EMPTY_CONFIRM: NonNullable<Routine['confirm']> = { keyword: '确认', command: '', ttlHours: 24 }
let created = 0
/** A rule a person just added: unnamed, so its card starts expanded and the name reads as a hint. */
function newRoutine(): Routine {
  created += 1
  return { id: `routine-${created.toString(36)}-${Date.now().toString(36)}`, name: '', enabled: true, when: { group: '' },
    run: { command: '', stdin: 'message', timeoutSeconds: 120 }, report: { to: '' } }
}
/**
 * Why a regular expression cannot match, or `undefined` when it can or is empty.
 * @param pattern The expression a rule holds.
 * @returns The engine's message, which the card shows in place.
 */
export function matchesProblem(pattern: string | undefined): string | undefined {
  if (!pattern?.trim()) return undefined
  return routinePatternProblem(pattern)
}
const RUN_TONES: Readonly<Record<string, TagTone>> = { running: 'info', succeeded: 'success', failed: 'danger',
  pending: 'warning', confirmed: 'success', expired: 'neutral', refused: 'danger' }
/** Word a run's state, leaving a state a newer host records as the code it is. */
function runLabel(t: T, state: string): string {
  switch (state) {
    case 'running': return t('automationRun.running')
    case 'succeeded': return t('automationRun.succeeded')
    case 'failed': return t('automationRun.failed')
    case 'pending': return t('automationRun.pending')
    case 'confirmed': return t('automationRun.confirmed')
    case 'expired': return t('automationRun.expired')
    case 'refused': return t('automationRun.refused')
    default: return state
  }
}
const byName = ([, left]: [string, string], [, right]: [string, string]) => left.localeCompare(right)

/** One rule as a foldable card: its name and switch in the head, and its condition, run, report and confirmation below. */
function RoutineCard({ routine, problem, groups, expanded, onToggle, onChange,
  onRemove }: { routine: Routine; problem: string | undefined; groups: Record<string, string>; expanded: boolean
  onToggle: () => void; onChange: (next: Routine) => void; onRemove: () => void }) {
  const { t } = usePanel()
  const list = useId()
  const name = routine.name.trim() || t('automationUnnamed')
  const editWhen = (patch: Partial<Routine['when']>) => onChange({ ...routine, when: { ...routine.when, ...patch } })
  const editRun = (patch: Partial<Routine['run']>) => onChange({ ...routine, run: { ...routine.run, ...patch } })
  // The confirmation is stored only while one of its fields holds something, so a rule that cannot be confirmed stays
  // without a `confirm` block instead of carrying empty strings the host would have to interpret.
  const editConfirm = (patch: Partial<NonNullable<Routine['confirm']>>) => {
    const next = { ...routine.confirm ?? EMPTY_CONFIRM, ...patch }
    const filled = Boolean(next.command.trim())
    onChange({ ...routine, confirm: filled ? next : undefined })
  }
  const options = Object.entries(groups).sort(byName)
  return <section className="dt-card dt-routine">
    <div className="dt-card-head">
      <button type="button" className="dt-routine-toggle" aria-expanded={expanded}
        aria-label={t(expanded ? 'automationCollapse' : 'automationExpand', { name })} onClick={onToggle}>
        <Icon name={expanded ? 'chevron-up' : 'chevron-down'} />
      </button>
      <div className="dt-row-main">
        <div className="dt-row-title">
          <span className="dt-card-title">{name}</span>
          {routine.enabled === false && <Tag tone="quiet">{t('automationDisabled')}</Tag>}
        </div>
        <div className="dt-row-meta">
          <span className="dt-mono">{routine.when.group || t('automationNoGroup')}</span>
        </div>
      </div>
      <Switch checked={routine.enabled !== false} onChange={enabled => onChange({ ...routine, enabled })}
        label={t('automationEnabledLabel', { name })} />
      <Button variant="ghost" size="sm" icon={<Icon name="trash" />} aria-label={t('automationDelete', { name })}
        onClick={onRemove} />
    </div>
    {expanded && <div className="dt-routine-body">
      <Field label={t('automationName')}>
        <Input value={routine.name} spellCheck={false} onChange={event => onChange({ ...routine, name: event.target.value })} />
      </Field>
      <div className="dt-subhead"><span className="dt-field-head">{t('automationWhen')}</span></div>
      <div className="dt-grid3">
        <Field label={t('automationGroup')} hint={t('automationGroupHint')}
          note={options.length ? undefined : t('automationNoGroups')}>
          <Input list={list} className="dt-mono" value={routine.when.group} spellCheck={false}
            onChange={event => editWhen({ group: event.target.value })} />
        </Field>
        {/* Stated under the field, not hidden in a tooltip: a display name here silently matches nobody. */}
        <Field label={t('automationSender')} note={t('automationSenderHint')}>
          <Input className="dt-mono" value={routine.when.sender ?? ''} spellCheck={false}
            onChange={event => editWhen({ sender: event.target.value || undefined })} />
        </Field>
        <Field label={t('automationMatches')} hint={t('automationMatchesHint')}
          note={problem && <span className="dt-error" role="alert">{t('automationMatchesInvalid', { error: problem })}</span>}>
          <Input className="dt-mono" value={routine.when.matches ?? ''} spellCheck={false}
            onChange={event => editWhen({ matches: event.target.value || undefined })} />
        </Field>
      </div>
      <datalist id={list}>{options.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</datalist>
      <div className="dt-subhead"><span className="dt-field-head">{t('automationRunSection')}</span></div>
      <Field label={t('automationCommand')} hint={t('automationCommandHint')}>
        <textarea className="dt-textarea dt-mono" rows={3} spellCheck={false} value={routine.run.command}
          onChange={event => editRun({ command: event.target.value })} />
      </Field>
      <div className="dt-grid3">
        <Field label={t('automationStdin')}>
          <select className="dt-select" value={routine.run.stdin ?? 'message'}
            onChange={event => editRun({ stdin: event.target.value === 'none' ? 'none' : 'message' })}>
            <option value="message">{t('automationStdinMessage')}</option>
            <option value="none">{t('automationStdinNone')}</option>
          </select>
        </Field>
        <Field label={t('automationTimeout')} hint={t('automationTimeoutHint')}>
          <Input type="number" min={LIMITS.routineTimeoutSeconds.min} max={LIMITS.routineTimeoutSeconds.max}
            value={routine.run.timeoutSeconds === undefined ? ''
            : String(routine.run.timeoutSeconds)}
            onChange={event => editRun({ timeoutSeconds: numberOf(event.target.value) ?? undefined })} />
        </Field>
        <Field label={t('automationReportTo')} hint={t('automationReportToHint')}>
          <Input list={list} className="dt-mono" value={routine.report.to} spellCheck={false}
            onChange={event => onChange({ ...routine, report: { to: event.target.value } })} />
        </Field>
      </div>
      <div className="dt-subhead"><span className="dt-field-head">{t('automationConfirmSection')}</span></div>
      <div className="dt-grid3">
        <Field label={t('automationConfirmKeyword')} hint={t('automationConfirmKeywordHint')}>
          <Input value={routine.confirm?.keyword ?? ''} spellCheck={false}
            onChange={event => editConfirm({ keyword: event.target.value || undefined })} />
        </Field>
        <Field label={t('automationConfirmCommand')} hint={t('automationConfirmCommandHint')}>
          <Input className="dt-mono" value={routine.confirm?.command ?? ''} spellCheck={false}
            onChange={event => editConfirm({ command: event.target.value })} />
        </Field>
        <Field label={t('automationConfirmTtl')} hint={t('automationConfirmTtlHint')}>
          <Input type="number" min={LIMITS.routineConfirmHours.min} max={LIMITS.routineConfirmHours.max}
            value={routine.confirm?.ttlHours === undefined ? ''
            : String(routine.confirm.ttlHours)}
            onChange={event => editConfirm({ ttlHours: numberOf(event.target.value) ?? undefined })} />
        </Field>
      </div>
    </div>}
  </section>
}

/** The recorded runs of every rule, newest first, each with its state badge and a failed run's error on demand. */
function RoutineRuns() {
  const { t, endpoint } = usePanel()
  const { data, error } = usePoll(() => endpoint<RoutineRun[]>('routines/runs', 'GET'), [])
  // A host without the route answers 404, which reads as a missing endpoint rather than an empty history.
  const missing = error instanceof ApiError && error.status === 404
  const [open, setOpen] = useState<string>()
  const runs = Array.isArray(data) ? data : []
  return <Section title={t('automationRuns')} count={data ? runs.length : undefined} hint={t('automationRunsIntro')}>
    {error && <p className="dt-error" role="alert">{t(missing ? 'automationRunsMissing' : 'automationRunsUnavailable',
      { detail: error.message })}</p>}
    {data && runs.length === 0 && <Hint>{t('automationRunsEmpty')}</Hint>}
    {runs.length > 0 && <table className="dt-table dt-routine-runs">
      <thead><tr><th>{t('automationRunId')}</th><th>{t('automationRunRoutine')}</th><th>{t('automationRunState')}</th>
        <th>{t('automationRunStarted')}</th><th>{t('automationRunSummary')}</th></tr></thead>
      <tbody>{runs.map(run => <Fragment key={run.id}>
        <tr>
          <td className="dt-mono">{run.id}</td>
          <td>{run.routine}</td>
          <td><Tag tone={RUN_TONES[run.state] ?? 'neutral'}>{runLabel(t, run.state)}</Tag></td>
          <td><When at={run.startedAt} /></td>
          <td>{run.summary || t('empty')}{run.error && <button type="button" className="dt-textlink"
            aria-expanded={open === run.id} onClick={() => setOpen(open === run.id ? undefined : run.id)}>
            {t('automationRunError')}</button>}</td>
        </tr>
        {open === run.id && run.error && <tr><td colSpan={5}>
          <pre className="dt-routine-error dt-mono">{run.error}</pre>
        </td></tr>}
      </Fragment>)}</tbody>
    </table>}
  </Section>
}

/**
 * The automation sub-page of the DingTalk Source: one card per rule, the safety notes it must state, and its run records.
 * @param props.groups The conversation names the DingTalk Source recorded, offered as choices beside each group field.
 * @param props.refreshGroups Reads the names again from the Source's group list.
 * @returns The rules with one save bar, followed by the run records.
 */
export function RoutineSettings({ groups, refreshGroups }: { groups: Record<string, string>
  refreshGroups: () => Promise<string[]> }) {
  const { t, call, notify } = usePanel()
  const { settings, reload } = useSettings()
  const { state } = usePanelData()
  const block = settings.blocks.executor
  const saved: RoutineBlock = { ...block.value, routines: routinesOf(block.value) }
  // A draft key of its own: the Execution settings draft the same block in a display form (numbers and lists as text),
  // and one block cannot hold two value forms. Both save through the same route and revision.
  const draft = useDraft<RoutineBlock>({ key: `dsh-superagent/draft/${state?.masterId ?? ''}/executor:routines`, saved,
    revision: block.revision, save: async (value, from) => {
      const result = await call('PUT settings/:block', { block: 'executor', body: { value, revision: from } })
      notify(t(result.restarting ? 'savedRestarting' : 'saved'))
      return result
    }, reload })
  const routines = draft.value.routines ?? []
  const problems = routines.map(routine => matchesProblem(routine.when.matches))
  const invalid = problems.some(problem => problem !== undefined)
  // The three fields a run cannot do without: a name to report, a group to match, and a group to report into.
  const incomplete = routines.some(routine => !routine.name.trim() || !routine.when.group.trim() || !routine.report.to.trim())
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const refresh = useAction(async () => {
    const added = await refreshGroups()
    notify(added.length ? t('labelsAdded', { names: added.join(t('listSeparator')) }) : t('labelsCurrent'))
  })
  const edit = (index: number, next: Routine) => draft.edit({ ...draft.value,
    routines: routines.map((routine, at) => at === index ? next : routine) })
  const add = () => {
    const routine = newRoutine()
    setOpen(list => ({ ...list, [routine.id]: true }))
    draft.edit({ ...draft.value, routines: [...routines, routine] })
  }
  // A save that would store an expression no message can match, or a rule missing the fields a run needs, is refused here.
  const submit = (event: FormEvent) => {
    if (invalid) { event.preventDefault(); notify(t('automationSaveBlocked')); return }
    if (incomplete) { event.preventDefault(); notify(t('automationIncomplete')); return }
    void draft.submit(event)
  }
  return <form className="dt-form" onSubmit={submit}>
    <Hint>{t('automationIntro')}</Hint>
    <section className="dt-banner dt-danger dt-automation-warnings" aria-label={t('automationWarnings')}>
      <ul>
        <li>{t('automationWarnIdentity')}</li>
        <li>{t('automationWarnReadOnly')}</li>
        <li>{t('automationWarnConfirm')}</li>
      </ul>
    </section>
    <div className="dt-subhead">
      <span className="dt-field-head">{t('automationRules')}</span>
      <span className="dt-subhead-actions">
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" />} disabled={refresh.busy || draft.busy}
          onClick={() => void refresh.run()}>{t('automationRefreshGroups')}</Button>
        <Button variant="ghost" size="sm" icon={<Icon name="plus" />} disabled={draft.busy}
          onClick={add}>{t('automationAdd')}</Button>
      </span>
    </div>
    {routines.length === 0 && <Hint>{t('automationEmpty')}</Hint>}
    <Fields disabled={draft.busy}>
      <div className="dt-form">{routines.map((routine, index) => <RoutineCard key={routine.id} routine={routine}
        problem={problems[index]} groups={groups} expanded={open[routine.id] ?? false}
        onToggle={() => setOpen(list => ({ ...list, [routine.id]: !(list[routine.id] ?? false) }))}
        onChange={next => edit(index, next)}
        onRemove={() => draft.edit({ ...draft.value, routines: routines.filter((_, at) => at !== index) })} />)}</div>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
    <RoutineRuns />
  </form>
}
