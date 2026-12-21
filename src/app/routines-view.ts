/** One recorded routine run as `GET routines/runs` reports it to the panel. */
import { runRow, type RoutineRun } from './routines.ts'

/** A run as the panel reads it; a state the panel has no words for reads as its own code. */
export interface RoutineRunView {
  id: string
  routine: string
  state: string
  startedAt: string
  summary?: string
  error?: string
}

/**
 * Project stored runs for `GET routines/runs`.
 * @param runs - rows from `store.routines.recent`, newest first.
 * @param now - the current time in milliseconds, at which a lapsed wait reads as expired, as the overview reads it.
 * @returns the panel's view of the same rows the overview lists: `status` becomes `state`, and the failure text —
 * the run's own, or the confirmation command's when that is what failed — becomes `error`.
 */
export function routineRunViews(runs: readonly RoutineRun[], now: number): RoutineRunView[] {
  return runs.map(run => {
    const row = runRow(run, now)
    return { id: row.id, routine: row.routineName || row.routine, state: row.status, startedAt: row.startedAt,
      ...row.summary ? { summary: row.summary } : {},
      ...row.error ? { error: row.error } : {} }
  })
}
