// Earlier versions of the app switched to local mode when opened without a connection, so what people added
// then is on this device, where the household never sees it. Found here, to offer it to them.
import type { ListItem, Recipe } from '../types'
import { LOCAL_KEY, type LocalData } from './backend'
import { readSaved, save } from './saved'

export interface Stranded {
  items: ListItem[] // still to buy
  recipes: Recipe[]
}

export function readStranded(): Stranded | null {
  const data = readSaved(LOCAL_KEY) as Partial<LocalData> | null
  const items = Array.isArray(data?.items) ? data.items.filter((i) => !i.checked) : []
  const recipes = Array.isArray(data?.recipes) ? data.recipes : []
  return items.length || recipes.length ? { items, recipes } : null
}

/** What's still to be taken over; null once it all is, or was discarded. */
export const saveStranded = (left: Stranded | null) => save(LOCAL_KEY, left)
