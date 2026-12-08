/** The ID cell of a Policy list: the candidates a Source reported, named so two same-named people differ, with a typed ID still accepted. */
import { useEffect, useId, useRef, useState } from 'react'
import type { PersonCandidate } from '../sources/kind.ts'
import { Input } from './controls.tsx'
import { usePanel } from './provider.tsx'
import type { T } from './text.ts'

/** How long typing pauses before the directory is asked, so a name costs one search rather than one per letter. */
const SEARCH_DEBOUNCE_MS = 300
/**
 * DingTalk's encrypted member ID (`$:LWCP_v1:$…`). No later message reports the same person under it, so a row that
 * holds one warns about it; the Source classifies the same prefix to decide which form it saves.
 */
const encrypted = (id: string): boolean => id.startsWith('$:')

/**
 * A Policy row's ID cell: focusing it lists the candidates the Source reported, typing a name searches the platform's
 * directory, and choosing one fills the ID. What is typed is always kept, because a person who has never spoken there
 * and is not in the directory is still named by an ID.
 * @param props.label The column's own label, which names the field for a screen reader.
 * @param props.source The Source kind whose candidates these are.
 * @param props.only Whether the list names people or bots, which the host keeps apart.
 * @param props.prompt What the candidate list offers, as the Source kind words it.
 * @param props.value The ID currently on the row.
 * @param props.onChange Receives the ID typed or chosen.
 */
export function PeopleCell({ label, source, only, prompt, value, onChange }: {
  label: string; source: string; only?: 'person' | 'bot' | undefined; prompt: string; value: string;
  /** Receives the ID typed or chosen, and the candidate itself when one was chosen, so the row can follow the person. */
  onChange: (next: string, candidate?: PersonCandidate) => void
}) {
  const { t, call } = usePanel()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<PersonCandidate[]>([])
  const [search, setSearch] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const listId = useId()
  const latest = useRef(0)
  const query = value.trim()
  useEffect(() => {
    if (!open) return
    // Answers may arrive out of order, and a slower answer for an earlier name must not replace the list a newer one set.
    const attempt = ++latest.current
    let active = true
    setSearch('loading')
    // A name waits for typing to pause; an empty field has nothing to type, so it lists what is known at once.
    const timer = setTimeout(() => { void (async () => {
      try {
        const answer = await call('GET people', { query: { source, ...only ? { kind: only } : {}, ...query ? { q: query } : {} } })
        if (!active || attempt !== latest.current) return
        setItems(answer.items)
        setSearch(answer.contactSearch === 'unavailable' ? 'unavailable' : 'ready')
      } catch {
        // A directory that cannot answer leaves the field usable: a typed ID is the path that always works.
        if (!active || attempt !== latest.current) return
        setSearch('unavailable')
      }
    })() }, query ? SEARCH_DEBOUNCE_MS : 0)
    return () => { active = false; clearTimeout(timer) }
  }, [open, query, source, only, call])
  const choose = (item: PersonCandidate) => { onChange(item.id, item); setOpen(false) }
  return <div className="dt-people">
    <Input className="dt-people-input dt-mono" aria-label={label} placeholder={prompt} value={value} spellCheck={false}
      autoComplete="off" role="combobox" aria-expanded={open} aria-controls={listId}
      onChange={event => { onChange(event.target.value); setOpen(true) }}
      onFocus={() => setOpen(true)}
      // The list closes on the way out, unless a click on a candidate takes focus first.
      onBlur={() => setOpen(false)}
      onKeyDown={event => { if (event.key === 'Escape') setOpen(false) }} />
    {encrypted(value) && <p className="dt-people-caveat">{t('peopleSealed')}</p>}
    {open && <ul className="dt-people-list" id={listId}>
      {items.map(item => <li key={`${item.source}:${item.id}`}>
        <button type="button" className="dt-people-choice" aria-current={item.id === value ? 'true' : undefined}
          title={[item.id, ...item.facts.flatMap(fact => fact.hint ? [fact.hint] : [])].join(t('peopleSeparator'))}
          // Keeping focus in the field means the candidate is still there to click when the press completes.
          onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
          {personLabel(t, item)}
        </button>
      </li>)}
      {items.length === 0 && search !== 'loading' && <li className="dt-people-note">{t('peopleEmpty')}</li>}
      {search === 'loading' && <li className="dt-people-note">{t('peopleSearching')}</li>}
      {search === 'unavailable' && <li className="dt-people-note">{t('peopleUnavailable')}</li>}
    </ul>}
  </div>
}

/**
 * One candidate as the panel writes it: the name, then what the ID is rather than the bare ID, then whatever tells this
 * person from a same-named one — `陈凯 · 钉钉ID …YLhmt · 员工ID 11561`.
 * @param t The panel's translator.
 * @param item The candidate to write.
 * @param facts Whether to add the facts beside it; a cell that already shows the ID writes the name alone.
 * @returns The parts joined by the list's separator.
 */
export function personLabel(t: T, item: PersonCandidate, facts = true): string {
  return [item.name, `${t(`personForm.${item.form}`)} ${item.shown}`,
    ...facts ? item.facts.map(fact => `${t(`personFact.${fact.kind}`)} ${fact.value}`) : []].filter(Boolean)
    .join(t('peopleSeparator'))
}