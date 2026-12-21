/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { RoutineRunView } from './routines-view.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { BrowseView } from './browse.ts'
import type { PeopleView } from './people.ts'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { WorkerMountFailure } from './mcp-servers.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type { ProjectIndexState } from './projects.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

import type { SourceCheck } from '../sources/kind.ts'

export interface Api {
  /** The project index's last snapshot, its skipped checkouts, its problem, and its difference from the one before. */
  'GET projects': { response: ProjectIndexState }
  /** Start a rescan and answer at once with `generating: true`; poll `GET projects` for the new snapshot. */
  'POST projects/refresh': { response: ProjectIndexState }
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  /** What the Execution settings can offer by name, without a person typing module names. */
  'GET executor/extras': { response: {
    servers: { name: string; transport: string; target: string; missing?: boolean }[]
    plugins: { name: string; version?: string; description?: string }[]
    /** Installed plugins the settings do not offer, each with the code of its reason; a code this panel does not know reads as itself. */
    skipped: { name: string; reason: string }[]
    /** Mounts that failed in this process, oldest first, so the panel can say which name did not load and why. */
    failures: WorkerMountFailure[]
    problem?: string } }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET sources/:id/check': { response: SourceCheck }
  /**
   * The candidate IDs a Policy list offers: the senders the recent Triggers name, and, when `q` is given, what the
   * Sources' directories answer for that name. `source` narrows both to one Source kind, and `kind` keeps a bots list
   * to bots, which a directory never names.
   */
  'GET people': { query?: { q?: string; source?: string; kind?: 'person' | 'bot' }; response: PeopleView }
  /** The subdirectories of one directory, so a person chooses the execution root instead of typing it. */
  'GET browse': { query?: { path?: string }; response: BrowseView }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  // The panel's run history reads its own endpoint, so a host without routines answers 404 instead of an empty list.
  'GET routines/runs': { response: RoutineRunView[] }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
