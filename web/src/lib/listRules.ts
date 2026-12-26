// What adding items and recipes does to a shopping list, the same way the API does it (api/src/grubgrab/handler.py).
// Used by local mode, and to show changes right away before the server has them.
import type { ListItem, NewItem, Recipe } from '../types'
import { addUp, aggregate, combine, type Aggregated } from './aggregate'

export const without = (items: ListItem[], id: string) => items.filter((i) => i.id !== id)

/** Put an item at the top, replacing any row with its id. */
export const onTop = (items: ListItem[], item: ListItem) => [item, ...without(items, item.id)]

/** Add an item by hand. Already on the list and not ticked: its quantity goes up instead. */
export function addToList(items: ListItem[], added: NewItem, id: string): { items: ListItem[]; item: ListItem } {
  let item: ListItem = { ...added, id, checked: false, recipes: [] }
  for (const listed of items.filter((i) => !i.checked)) {
    const total = addUp(listed, added)
    if (!total) continue
    item = { ...listed, quantity: total.quantity, unit: total.unit }
    break
  }
  return { items: onTop(items, item), item }
}

/** Replace drops everything; append folds into unticked items only. */
export function makeList(
  items: ListItem[],
  recipes: Recipe[],
  mode: 'replace' | 'append',
  idFor: (item: Aggregated) => string,
): ListItem[] {
  const kept = mode === 'append' ? items : []
  const fresh = combine([...kept.filter((i) => !i.checked), ...aggregate(recipes)])
  return [...kept.filter((i) => i.checked), ...fresh.map((i) => ({ ...i, id: idFor(i), checked: false }))]
}

/** The recipes under "To cook" once these were picked too. */
export const alsoToCook = (toCook: string[] | undefined, ids: string[]) => [...new Set([...(toCook ?? []), ...ids])].sort()
