import { AppError } from '../i18n/errors'
import type { AccessRequest, Backend, FeedbackBody, Household, ImportedRecipe, ListItem, NewItem, Recipe, RecipeInput } from '../types'
import { aisleKey } from './aisles'
import { getAccessToken } from './auth'
import type { AppConfig } from './config'
import { giveUpAfter, send } from './connection'
import { record, routeOf } from './journey'
import { addToList, alsoToCook, makeList, without } from './listRules'
import { save } from './saved'

export class AuthRequiredError extends Error {
  name = 'AuthRequiredError'
}

/** The import job an error came from, if any (so a problem report can include it). */
export const jobIdOf = (error: unknown): string | undefined => (error as { jobId?: string } | null)?.jobId

/** Did the server understand the request and say no? (Rather than having a problem, or being too busy.) */
export const isRefusal = (error: unknown) => {
  const status = (error as { status?: number } | null)?.status ?? 0
  return status >= 400 && status < 500 && status !== 429
}

export const uid = () => crypto.randomUUID().replace(/-/g, '')

const withJob = <E extends Error>(error: E, jobId: string) => Object.assign(error, { jobId })

/** How "Fill from link" waits for its background job. */
export interface ImportTiming {
  pollMs: number
  timeoutMs: number
}
const IMPORT_TIMING: ImportTiming = { pollMs: 2000, timeoutMs: 250_000 } // a little past the worker's 240 s
/** How long to wait for loading and for list changes. Those are safe to send again; for anything else (saving a
 * recipe, say) we can't tell whether it went through, so that's left to the browser. */
export const ANSWER_TIMEOUT_MS = 10_000
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type ImportJob =
  | { status: 'pending' }
  | { status: 'done'; recipe: ImportedRecipe['recipe'] }
  | { status: 'failed'; error: string; errorCode?: string }

// ---------------------------------------------------------------------------
// Cloud: talks to the Lambda API. Data is shared across a household.
// ---------------------------------------------------------------------------
export class CloudBackend implements Backend {
  readonly mode = 'cloud' as const
  private cfg: AppConfig
  private timing: ImportTiming
  constructor(cfg: AppConfig, timing: ImportTiming = IMPORT_TIMING) {
    this.cfg = cfg
    this.timing = timing
  }

  private req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const repeatable = method === 'GET' || path.startsWith('/list') || path.startsWith('/household/aisles') || path.startsWith('/household/to-cook')
    if (!repeatable) return this.request(method, path, body)
    return giveUpAfter(ANSWER_TIMEOUT_MS, (signal) => this.request(method, path, body, signal))
  }

  private async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const token = await getAccessToken(this.cfg)
    if (!token) throw new AuthRequiredError('Please sign in')
    const started = Date.now()
    const step = { type: 'api' as const, route: `${method} ${routeOf(path)}` }
    let res: Response
    try {
      res = await send(`${this.cfg.apiUrl.replace(/\/$/, '')}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal,
      })
    } catch (e) {
      record({ ...step, status: 0, ms: Date.now() - started }) // no connection
      throw e
    }
    const requestId = res.headers.get('apigw-requestid') ?? undefined
    record({ ...step, status: res.status, ms: Date.now() - started, ...(requestId ? { requestId } : {}) })
    if (res.status === 401) throw new AuthRequiredError('Please sign in')
    if (!res.ok) {
      // The API sends a message code (shown in the person's language) with its English text.
      const err = await res.json().catch(() => ({}))
      const error = err.code
        ? new AppError(err.code, err.params ?? {}, err.error)
        : err.error
          ? new Error(err.error)
          : new AppError('request_failed', { status: res.status }, `Request failed (${res.status})`)
      throw Object.assign(error, { status: res.status })
    }
    return (res.status === 204 ? undefined : await res.json()) as T
  }

  me = () => this.req<Household>('GET', '/me')
  createHousehold = (language = 'en') => this.req<Household>('POST', '/household', { language })
  saveLanguage = async (language: string) => {
    await this.req('PATCH', '/me', { language })
  }
  setRecipeLanguage = (language: string) => this.req<Household>('PUT', '/household/recipe-language', { language })
  joinHousehold = (code: string) => this.req<Household>('POST', '/household/join', { code })
  rotateInvite = () => this.req<Household>('POST', '/household/invite')
  setAisle = (name: string, aisle: string) => this.req<Household>('PUT', '/household/aisles', { name, aisle })
  removeToCook = (recipeId: string) => this.req<Household>('DELETE', `/household/to-cook/${encodeURIComponent(recipeId)}`)
  /** Starts the AI import (a background job on the server, written in the household's recipe language),
   *  then checks on it until it's finished. */
  importRecipe = async (link: string): Promise<ImportedRecipe> => {
    const { jobId, remaining } = await this.req<{ jobId: string; remaining: number }>('POST', '/recipes/import', { link })
    const deadline = Date.now() + this.timing.timeoutMs
    for (;;) {
      const job = await this.req<ImportJob>('GET', `/recipes/import/${jobId}`)
      if (job.status === 'done') return { recipe: job.recipe, remaining, jobId }
      if (job.status === 'failed')
        throw withJob(job.errorCode ? new AppError(job.errorCode, {}, job.error) : new Error(job.error), jobId)
      if (Date.now() + this.timing.pollMs > deadline)
        throw withJob(
          new AppError('import_slow', {}, 'Reading that page is taking too long. Try again later, or add the recipe by hand.'),
          jobId,
        )
      await sleep(this.timing.pollMs)
    }
  }
  deleteAccount = async () => {
    await this.req('DELETE', '/me')
  }
  sendFeedback = async (body: FeedbackBody) => {
    await this.req('POST', '/feedback', body)
  }
  listAccessRequests = () => this.req<AccessRequest[]>('GET', '/admin/requests')
  decideAccess = async (username: string, approve: boolean) => {
    await this.req('POST', `/admin/requests/${encodeURIComponent(username)}/${approve ? 'approve' : 'decline'}`)
  }
  declineAllPending = async () => (await this.req<{ declined: number }>('POST', '/admin/requests/decline-pending')).declined
  listRecipes = () => this.req<Recipe[]>('GET', '/recipes')
  createRecipe = (r: RecipeInput) => this.req<Recipe>('POST', '/recipes', r)
  updateRecipe = (id: string, r: RecipeInput) => this.req<Recipe>('PUT', `/recipes/${id}`, r)
  deleteRecipe = (id: string) => this.req<void>('DELETE', `/recipes/${id}`)
  getList = () => this.req<ListItem[]>('GET', '/list')
  generateList = (recipeIds: string[], mode: 'replace' | 'append', id: string, seen: string[]) =>
    this.req<ListItem[]>('POST', '/list/generate', { recipeIds, mode, id, seen })
  addItem = (item: NewItem, id: string) => this.req<ListItem>('POST', '/list/items', { ...item, id })
  setChecked = (id: string, checked: boolean) => this.req<ListItem>('PATCH', `/list/items/${id}`, { checked })
  deleteItem = (id: string) => this.req<void>('DELETE', `/list/items/${id}`)
  removeItems = (ids: string[]) => this.req<void>('POST', '/list/remove', { ids })
}

// ---------------------------------------------------------------------------
// Local: everything in localStorage. Used when no /config.json is deployed,
// so the app is usable straight from `npm run dev`.
// ---------------------------------------------------------------------------
export const LOCAL_KEY = 'gg.local'
export interface LocalData {
  recipes: Recipe[]
  items: ListItem[]
  aisles: Record<string, string>
  toCook: string[]
}

const sortItems = (items: ListItem[]) =>
  [...items].sort((a, b) => Number(a.checked) - Number(b.checked) || a.name.localeCompare(b.name))

export class LocalBackend implements Backend {
  readonly mode = 'local' as const

  private load(): LocalData {
    let data: Partial<LocalData> | null = null
    try {
      data = JSON.parse(localStorage.getItem(LOCAL_KEY) ?? 'null')
    } catch {
      // Corrupt storage: start fresh rather than crash.
    }
    return {
      recipes: Array.isArray(data?.recipes) ? data.recipes : [],
      items: Array.isArray(data?.items) ? data.items : [],
      aisles: data?.aisles && typeof data.aisles === 'object' && !Array.isArray(data.aisles) ? data.aisles : {},
      toCook: Array.isArray(data?.toCook) ? data.toCook : [],
    }
  }
  private save(d: LocalData) {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(d))
  }

  async me(): Promise<Household> {
    const d = this.load()
    return { householdId: 'local', inviteCode: null, aisles: d.aisles, toCook: d.toCook }
  }
  async setAisle(name: string, aisle: string): Promise<Household> {
    const d = this.load()
    d.aisles[aisleKey(name)] = aisle
    this.save(d)
    return this.me()
  }
  async removeToCook(recipeId: string): Promise<Household> {
    const d = this.load()
    d.toCook = d.toCook.filter((id) => id !== recipeId)
    this.save(d)
    return this.me()
  }
  async createHousehold(): Promise<Household> {
    return this.me() // this device is the household
  }
  // No account and no shared household in local mode: the language picker alone decides.
  async saveLanguage(): Promise<void> {}
  async setRecipeLanguage(): Promise<Household> {
    return this.me()
  }
  async joinHousehold(): Promise<Household> {
    throw new AppError('cloud_only', {}, 'Sharing needs the cloud version — see the README to deploy.')
  }
  async rotateInvite(): Promise<Household> {
    throw new AppError('cloud_only', {}, 'Sharing needs the cloud version — see the README to deploy.')
  }
  async deleteAccount(): Promise<void> {
    save(LOCAL_KEY, null)
  }
  async sendFeedback(): Promise<void> {} // local mode: no server to send it to
  async importRecipe(): Promise<ImportedRecipe> {
    throw new AppError('cloud_only', {}, 'Recipe import needs the cloud version — see the README to deploy.')
  }
  // Nobody signs up in local mode, so there is never anyone to approve.
  async listAccessRequests(): Promise<AccessRequest[]> {
    return []
  }
  async decideAccess(): Promise<void> {}
  async declineAllPending(): Promise<number> {
    return 0
  }
  async listRecipes() {
    return this.load().recipes.sort((a, b) => a.title.localeCompare(b.title))
  }
  async createRecipe(r: RecipeInput) {
    const d = this.load()
    const recipe = { ...r, id: uid() }
    d.recipes.push(recipe)
    this.save(d)
    return recipe
  }
  async updateRecipe(id: string, r: RecipeInput) {
    const d = this.load()
    const recipe = { ...r, id }
    d.recipes = d.recipes.map((x) => (x.id === id ? recipe : x))
    this.save(d)
    return recipe
  }
  async deleteRecipe(id: string) {
    const d = this.load()
    d.recipes = d.recipes.filter((x) => x.id !== id)
    d.toCook = d.toCook.filter((x) => x !== id)
    this.save(d)
  }
  async getList() {
    return sortItems(this.load().items)
  }
  async generateList(recipeIds: string[], mode: 'replace' | 'append') {
    if (recipeIds.length === 0) throw new AppError('pick_recipe', {}, 'Pick at least one recipe')
    const d = this.load()
    const recipes = [...new Set(recipeIds)].map((id) => {
      const recipe = d.recipes.find((r) => r.id === id)
      if (!recipe) throw new AppError('recipe_not_found', {}, `Recipe ${id} not found`)
      return recipe
    })
    d.items = makeList(d.items, recipes, mode, uid)
    d.toCook = alsoToCook(d.toCook, recipes.map((r) => r.id)) // as the API does
    this.save(d)
    return sortItems(d.items)
  }
  async addItem(added: NewItem, id = uid()) {
    const d = this.load()
    const { item } = addToList(d.items, added, id)
    this.save({ ...d, items: [...without(d.items, item.id), item] })
    return item
  }
  async setChecked(id: string, checked: boolean) {
    const d = this.load()
    const item = d.items.find((i) => i.id === id)
    if (!item) throw new AppError('item_not_found', {}, 'Item not found')
    item.checked = checked
    this.save(d)
    return item
  }
  async deleteItem(id: string) {
    const d = this.load()
    d.items = d.items.filter((i) => i.id !== id)
    this.save(d)
  }
  async removeItems(ids: string[]) {
    const d = this.load()
    this.save({ ...d, items: d.items.filter((i) => !ids.includes(i.id)) })
  }
}
