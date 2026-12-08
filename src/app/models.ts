import type { Context } from '@deepseek-ai/cordis'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'

type CatalogSource = Context & {
  modelController?: { catalog(): Promise<ModelCatalog> }
  sessionController?: { modelCatalog(): Promise<ModelCatalog> }
}

/**
 * Read the host's model catalog.
 *
 * DSH renamed this surface: `sessionController.modelCatalog()` became
 * `modelController.catalog()`. Both are tried so a plugin built against either
 * release reads the catalog instead of reporting that suggestions are missing.
 * @param context - Host context carrying the controllers.
 * @returns the catalog, or a reason this process exposes neither surface.
 */
export async function modelCatalog(context: Context): Promise<ModelCatalog> {
  const source = context as CatalogSource
  if (typeof source.modelController?.catalog === 'function') return source.modelController.catalog()
  if (typeof source.sessionController?.modelCatalog === 'function') return source.sessionController.modelCatalog()
  throw new Error('this DSH release exposes no model catalog (neither modelController.catalog nor sessionController.modelCatalog)')
}
