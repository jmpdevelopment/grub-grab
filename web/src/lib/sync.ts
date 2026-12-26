// The app's data: the last copy from the server, plus the changes it doesn't have yet. What's on screen is
// always the two together, so a change shows at once, survives closing the app, and simply waits when there's
// no connection. Both are kept on this device. If the server refuses a change it's dropped, which undoes it.
import { AppError } from '../i18n/errors'
import type { Backend, Household, ListItem, NewItem, Recipe } from '../types'
import { sameItemKey } from './aggregate'
import { aisleKey, type Aisle } from './aisles'
import { AuthRequiredError, isRefusal, uid } from './backend'
import { isNoConnection, NoConnectionError } from './connection'
import { addToList, alsoToCook, makeList, onTop, without } from './listRules'
import { readSaved, save } from './saved'

const KEY = 'gg.synced'
/** How often a change is sent again while the server answers with errors, before giving up on it. */
export const MAX_TRIES = 100

export type Change =
  | { type: 'add'; item: NewItem }
  | { type: 'check'; id: string; checked: boolean }
  | { type: 'remove'; ids: string[] }
  | { type: 'generate'; recipeIds: string[]; mode: 'replace' | 'append'; seen: string[] }
  | { type: 'aisle'; name: string; aisle: Aisle }
  | { type: 'cooked'; recipeId: string }

/** `op` identifies the change: the server uses it to make a change that arrives twice only once.
 * `tries` is set once it couldn't be sent, and counts the times the server had a problem with it since. */
type Op = Change & { op: string; tries?: number }

/** 'waiting': it will be sent when there's a connection. */
export type Outcome = 'done' | 'waiting' | 'refused'

interface Data {
  household: Household | null
  recipes: Recipe[]
  items: ListItem[]
  /** Recipes and list have been loaded at least once (now, or an earlier time on this device). */
  loaded: boolean
}

export interface View extends Data {
  offline: boolean
  /** Changes the server doesn't have yet. */
  waiting: number
}

const EMPTY: Data = { household: null, recipes: [], items: [], loaded: false }
export const EMPTY_VIEW: View = { ...EMPTY, offline: false, waiting: 0 }

// Items of a list the server hasn't made yet have an id we can recognise in its answer.
const draftId = (op: string, item: { name: string; unit: string }) => `${op}:${sameItemKey(item)}`
const isDraft = (id: string) => id.includes(':')

/** The data as it will be once the server has made this change. */
function preview(data: Data, op: Op): Data {
  const { items, household } = data
  switch (op.type) {
    case 'add':
      return { ...data, items: addToList(items, op.item, op.op).items }
    case 'check':
      return { ...data, items: items.map((i) => (i.id === op.id ? { ...i, checked: op.checked } : i)) }
    case 'remove':
      return { ...data, items: items.filter((i) => !op.ids.includes(i.id)) }
    case 'generate':
      return {
        ...data,
        items: makeList(items, data.recipes.filter((r) => op.recipeIds.includes(r.id)), op.mode, (i) => draftId(op.op, i)),
        household: household && { ...household, toCook: alsoToCook(household.toCook, op.recipeIds) },
      }
    case 'aisle':
      return { ...data, household: household && { ...household, aisles: { ...household.aisles, [aisleKey(op.name)]: op.aisle } } }
    case 'cooked':
      return { ...data, household: household && { ...household, toCook: household.toCook?.filter((id) => id !== op.recipeId) } }
  }
}

/** The same change, with item ids the server has since replaced by its own. */
function renamed(op: Op, ids: Map<string, string>): Op {
  const rename = (id: string) => ids.get(id) ?? id
  if (op.type === 'check') return { ...op, id: rename(op.id) }
  if (op.type === 'remove') return { ...op, ids: op.ids.map(rename) }
  if (op.type === 'generate') return { ...op, seen: op.seen.map(rename) }
  return op
}

/** What a change the server made means for our copy, and the ids it gave to items that had one of ours. */
interface Sent {
  base: () => Partial<Data>
  ids?: Map<string, string>
}

export class SyncStore {
  private backend: Backend
  /** Whose data this is, so the next person to sign in here never gets it. Null: don't keep a copy. */
  private owner: string | null
  private base: Data = EMPTY
  private ops: Op[] = []
  private offline = false
  private current: View = EMPTY_VIEW
  private listeners = new Set<() => void>()
  private sending: Promise<void> | null = null
  private onError: (error: unknown) => void = () => {}
  private outcomes = new Map<string, (outcome: Outcome) => void>()
  /** Goes up with every change made or finished: an answer that overlaps one may be from before it. */
  private changes = 0

  constructor(backend: Backend, owner: string | null) {
    this.backend = backend
    this.owner = owner
    const saved = readSaved(KEY) as { owner: string; base: Data; ops: Op[] } | null
    if (owner !== null && saved?.owner === owner) this.update(saved.base, saved.ops)
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }
  view = () => this.current
  /** Where errors go that no one is waiting for: a refused change, or having to sign in again. */
  reportErrorsTo(onError: (error: unknown) => void) {
    this.onError = onError
  }
  get busy() {
    return this.sending !== null
  }

  /** Remove what's kept on this device, for good (signing out, deleting the account). */
  forget() {
    this.owner = null
    save(KEY, null)
  }

  private update(base: Partial<Data>, ops = this.ops) {
    this.base = { ...this.base, ...base }
    this.ops = ops
    this.current = { ...ops.reduce(preview, this.base), offline: this.offline, waiting: ops.length }
    if (this.owner !== null) save(KEY, { owner: this.owner, base: this.base, ops })
    this.listeners.forEach((listener) => listener())
  }

  setOffline(offline: boolean) {
    if (offline === this.offline) return
    this.offline = offline
    this.update({})
  }

  /** Wait for the server, noting whether it could be reached. */
  private async reach<T>(work: Promise<T>): Promise<T> {
    try {
      const result = await work
      this.setOffline(false)
      return result
    } catch (e) {
      this.setOffline(isNoConnection(e))
      throw e
    }
  }

  // ---- changes ---------------------------------------------------------------

  /** Make a change: on screen at once, on the server as soon as possible. */
  change(change: Change): Promise<Outcome> {
    const op: Op = { ...change, op: uid() }
    this.changes++
    this.update({}, [...this.ops, op])
    const outcome = new Promise<Outcome>((resolve) => this.outcomes.set(op.op, resolve))
    void this.flush()
    // Offline there's no knowing how long an attempt takes to fail, so don't keep the person waiting for it.
    return this.offline ? Promise.resolve('waiting') : outcome
  }

  /** Send the changes the server doesn't have yet, in order. Never throws. */
  flush(): Promise<void> {
    if (!this.ops.length) return Promise.resolve()
    return (this.sending ??= this.sendAll())
  }

  private async sendAll() {
    while (this.ops.length) {
      const op = this.ops[0]
      try {
        const { base, ids } = await this.reach(this.sendOne(op))
        if (this.ops[0]?.op === op.op) this.finish(op, 'done', base(), ids)
      } catch (e) {
        if (this.ops[0]?.op !== op.op) continue // they left the household meanwhile, so it no longer matters
        const signedOut = e instanceof AuthRequiredError
        const retry = isNoConnection(e) || signedOut || (op.tries !== undefined && op.tries < MAX_TRIES && !isRefusal(e))
        if (retry) {
          const tries = this.offline || signedOut ? (op.tries ?? 0) : op.tries! + 1
          this.update({}, [{ ...op, tries }, ...this.ops.slice(1).map((o) => ({ tries: 0, ...o }))])
          for (const waiting of this.outcomes.values()) waiting('waiting')
          this.outcomes.clear()
          if (signedOut) this.onError(e)
          break
        }
        this.finish(op, 'refused')
        this.onError(e)
      }
    }
    this.sending = null
  }

  private finish(op: Op, outcome: Outcome, base: Partial<Data> = {}, ids = new Map<string, string>()) {
    this.changes++
    this.update(base, this.ops.slice(1).map((o) => renamed(o, ids)))
    this.outcomes.get(op.op)?.(outcome)
    this.outcomes.delete(op.op)
  }
  private async sendOne(op: Op): Promise<Sent> {
    switch (op.type) {
      case 'add': {
        const item = await this.backend.addItem(op.item, op.op) // the new item, or the listed one it added up with
        return { base: () => ({ items: onTop(this.base.items, item) }), ids: new Map([[op.op, item.id]]) }
      }
      case 'check':
        return this.sendCheck(op.id, op.checked)
      case 'remove': {
        const ids = op.ids.filter((id) => !isDraft(id))
        if (ids.length === 1) await this.backend.deleteItem(ids[0])
        else if (ids.length) await this.backend.removeItems(ids)
        return { base: () => ({ items: this.base.items.filter((i) => !op.ids.includes(i.id)) }) }
      }
      case 'generate': {
        const items = await this.backend.generateList(op.recipeIds, op.mode, op.op, op.seen)
        return {
          base: () => ({ items, household: this.base.household && { ...this.base.household, toCook: alsoToCook(this.base.household.toCook, op.recipeIds) } }),
          ids: new Map(items.filter((i) => !i.checked).map((i) => [draftId(op.op, i), i.id])),
        }
      }
      case 'aisle': {
        const { aisles } = await this.backend.setAisle(op.name, op.aisle)
        return { base: () => ({ household: this.base.household && { ...this.base.household, aisles } }) }
      }
      case 'cooked': {
        const { toCook } = await this.backend.removeToCook(op.recipeId)
        return { base: () => ({ household: this.base.household && { ...this.base.household, toCook } }) }
      }
    }
  }

  private async sendCheck(id: string, checked: boolean): Promise<Sent> {
    const gone = { base: () => ({ items: without(this.base.items, id) }) } // someone else removed it: nothing to tick
    if (isDraft(id)) return gone
    try {
      const item = await this.backend.setChecked(id, checked)
      return { base: () => ({ items: this.base.items.map((i) => (i.id === id ? item : i)) }) }
    } catch (e) {
      if (e instanceof AppError && e.code === 'item_not_found') return gone
      throw e
    }
  }

  // ---- loading ----------------------------------------------------------------

  /** Take over the household from the server. Another one than before: nothing of the old one applies any more. */
  setHousehold(household: Household) {
    const before = this.base.household
    if (before && before.householdId !== household.householdId) this.update({ ...EMPTY, household }, [])
    else this.update({ household })
  }

  /** Change our copy after something that was done on the server directly, not through `change`. */
  updateHousehold(patch: Partial<Household>) {
    this.update({ household: this.base.household && { ...this.base.household, ...patch } })
  }
  updateRecipes(next: (recipes: Recipe[]) => Recipe[]) {
    this.update({ recipes: next(this.base.recipes) })
  }

  async loadHousehold(): Promise<Household> {
    const changes = this.changes
    const h = await this.reach(this.backend.me())
    const mine = this.base.household
    // Something changed meanwhile, so the answer may be from before that: keep what we know.
    this.setHousehold(mine && changes !== this.changes ? { ...h, aisles: mine.aisles, toCook: mine.toCook } : h)
    return h
  }

  /** Send what's waiting, then load the recipes and the list. */
  async load(): Promise<void> {
    for (;;) {
      await this.flush()
      if (this.offline && this.ops.length) throw new NoConnectionError()
      if (this.ops.length) return // the server has a problem with one: try again later
      const changes = this.changes
      const [recipes, items] = await this.reach(Promise.all([this.backend.listRecipes(), this.backend.getList()]))
      if (changes === this.changes) return this.update({ recipes, items, loaded: true })
    }
  }

  /** Bring in the other phone's changes to the list. */
  async poll(): Promise<void> {
    await this.flush()
    if (this.ops.length) return
    const changes = this.changes
    const items = await this.reach(this.backend.getList())
    if (changes === this.changes) this.update({ items }) // else the next poll catches up
  }
}
