/** One recorded routine run as the panel reads it. The panel renders an unrecognized state as its own code. */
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
 * @returns the panel's view, renaming `status` to `state` and folding the failure text into `error`.
 */
export function routineRunViews(runs: readonly { id: string; routineName: string; routine: string; status: string
  startedAt: string; outcome?: { summary?: string; error?: string } }[]): RoutineRunView[] {
  return runs.map(run => ({ id: run.id, routine: run.routineName || run.routine, state: run.status, startedAt: run.startedAt,
    ...run.outcome?.summary ? { summary: run.outcome.summary } : {},
    ...run.outcome?.error ? { error: run.outcome.error } : {} }))
}
