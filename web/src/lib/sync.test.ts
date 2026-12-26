import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AppError } from '../i18n/errors'
import type { Backend, ListItem, Recipe } from '../types'
import { AuthRequiredError, isRefusal, LocalBackend } from './backend'
import { NoConnectionError } from './connection'
import { MAX_TRIES, SyncStore } from './sync'

const SOUP: Recipe = { id: 'soup', title: 'Soup', servings: null, notes: '', ingredients: [{ name: 'Leek', quantity: 2, unit: '' }] }
const HOME = { householdId: 'h1', inviteCode: 'ABC' }
const offline = () => Promise.reject(new NoConnectionError())
const down = () => Promise.reject(Object.assign(new Error('down'), { status: 503 }))

/** The server, as far as the store knows: local mode's rules, with any call replaceable. */
class FakeServer extends LocalBackend {
  household = HOME
  async me() {
    return { ...(await super.me()), ...this.household }
  }
}
let server: FakeServer
let store: SyncStore
const errors = vi.fn()

function open(owner: string | null = 'alice') {
  store = new SyncStore(server as Backend, owner)
  store.reportErrorsTo(errors)
  return store
}
const names = () => store.view().items.map((i) => (i.checked ? `${i.name} ✓` : i.name))
const add = (name: string) => store.change({ type: 'add', item: { name, quantity: null, unit: '' } })
/** Until the attempt that a change made offline starts has failed too. */
const idle = () => vi.waitFor(() => expect(store.busy).toBe(false))
const idOf = (name: string) => store.view().items.find((i) => i.name === name)!.id
const serverNames = async () => (await server.getList()).map((i) => (i.checked ? `${i.name} ✓` : i.name))

beforeEach(async () => {
  errors.mockReset()
  server = new FakeServer()
  open()
  await store.loadHousehold()
  await store.load()
})

describe('changes made without a connection', () => {
  it('follow an item into the row the server added it to', async () => {
    const add_ = vi.spyOn(server, 'addItem').mockImplementation(offline)
    expect(await add('Milk')).toBe('waiting')
    expect(await store.change({ type: 'check', id: idOf('Milk'), checked: true })).toBe('waiting')
    expect(names()).toEqual(['Milk ✓'])
    await idle()
    add_.mockRestore()
    const theirs = await server.addItem({ name: 'Milk', quantity: 2, unit: '' }) // on the other phone
    await store.load()
    expect(await server.getList()).toEqual([{ ...theirs, quantity: 3, checked: true }])
    expect(store.view()).toMatchObject({ offline: false, waiting: 0, items: [{ id: theirs.id, checked: true }] })
  })

  it('a second new list replaces the first one, whichever ids it got', async () => {
    store.updateRecipes(() => [SOUP])
    const made = vi.spyOn(server, 'generateList').mockImplementation(offline)
    await store.change({ type: 'generate', recipeIds: ['soup'], mode: 'append', seen: [] })
    const draft = idOf('Leek')
    await store.change({ type: 'generate', recipeIds: ['soup'], mode: 'replace', seen: [draft] })
    expect(names()).toEqual(['Leek'])
    const leek = (id: string): ListItem => ({ id, name: 'Leek', quantity: 2, unit: '', checked: false, recipes: ['Soup'] })
    await idle()
    made.mockReset()
    made.mockResolvedValueOnce([{ ...leek('old'), checked: true }, leek('i1')]).mockResolvedValueOnce([leek('i2')])
    await store.flush()
    expect(made).toHaveBeenLastCalledWith(['soup'], 'replace', expect.any(String), ['i1'])
  })

  it('on a list that then could not be made are dropped with it', async () => {
    store.updateRecipes(() => [SOUP]) // deleted on the other phone
    const made = vi.spyOn(server, 'generateList').mockImplementation(offline)
    await store.change({ type: 'generate', recipeIds: ['soup'], mode: 'append', seen: [] })
    const leek = idOf('Leek')
    await store.change({ type: 'check', id: leek, checked: true })
    await store.change({ type: 'remove', ids: [leek] })
    const [check, remove] = [vi.spyOn(server, 'setChecked'), vi.spyOn(server, 'removeItems')]
    await idle()
    made.mockRejectedValue(Object.assign(new AppError('recipe_not_found'), { status: 404 }))
    await store.flush()
    expect(errors).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: 'recipe_not_found' }))
    expect(store.view()).toMatchObject({ items: [], waiting: 0 })
    expect(check).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('are given up on only after the server has had trouble with them many times', async () => {
    vi.spyOn(server, 'addItem').mockImplementationOnce(offline).mockImplementation(down)
    await add('Milk')
    for (let i = 0; i < MAX_TRIES; i++) await store.load()
    expect(names()).toEqual(['Milk'])
    expect(errors).not.toHaveBeenCalled()
    await store.poll()
    expect(names()).toEqual([])
    expect(errors).toHaveBeenCalledOnce()
  })

  it('hold back loading until they are sent, so the list never jumps back', async () => {
    vi.spyOn(server, 'addItem').mockImplementation(offline)
    const list = vi.spyOn(server, 'getList')
    await add('Milk')
    await expect(store.load()).rejects.toMatchObject({ code: 'no_connection' })
    await store.poll()
    expect(list).not.toHaveBeenCalled()
    expect(names()).toEqual(['Milk'])
  })

  it('refused before the app is listening for errors are still undone', async () => {
    store = new SyncStore(server as Backend, null)
    vi.spyOn(server, 'addItem').mockImplementation(down)
    expect(await add('Milk')).toBe('refused')
    expect(names()).toEqual([])
  })

  it('wait for the person to sign in again', async () => {
    vi.spyOn(server, 'addItem').mockRejectedValueOnce(new AuthRequiredError())
    expect(await add('Milk')).toBe('waiting')
    expect(errors).toHaveBeenCalledWith(expect.any(AuthRequiredError))
    open()
    expect(names()).toEqual(['Milk'])
    await store.poll()
    expect(await serverNames()).toEqual(['Milk'])
  })

  it('go when the person has moved to another household meanwhile', async () => {
    let answer!: (item: ListItem) => void
    vi.spyOn(server, 'addItem').mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    void add('Milk')
    server.household = { householdId: 'h2', inviteCode: 'XYZ' }
    await store.loadHousehold()
    answer({ id: 'm', name: 'Milk', quantity: null, unit: '', checked: false, recipes: [] })
    await store.flush()
    expect(store.view()).toMatchObject({ items: [], waiting: 0, household: { householdId: 'h2' } })
  })

  it('go too if they fail after the move', async () => {
    let refuse!: (e: Error) => void
    vi.spyOn(server, 'addItem').mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)))
    void add('Milk')
    store.setHousehold({ householdId: 'h2', inviteCode: 'XYZ' })
    refuse(new Error('no'))
    await store.flush()
    expect(errors).not.toHaveBeenCalled()
  })
})

describe('loading while something changes', () => {
  it('starts over, so an answer from before the change is never shown', async () => {
    const list = vi.spyOn(server, 'getList').mockImplementationOnce(async () => {
      await add('Milk')
      return []
    })
    await store.load()
    expect(names()).toEqual(['Milk'])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('keeps an aisle picked while the household was loading', async () => {
    vi.spyOn(server, 'me').mockImplementationOnce(async () => {
      await store.change({ type: 'aisle', name: 'Milk', aisle: 'dairy' })
      return { ...HOME, inviteCode: 'NEW', aisles: {} }
    })
    await store.loadHousehold()
    expect(store.view().household).toMatchObject({ inviteCode: 'NEW', aisles: { milk: 'dairy' } })
  })
})

it('works before the household has loaded (the server had a problem with it)', async () => {
  localStorage.clear()
  open(null)
  store.updateHousehold({ inviteCode: 'X' })
  await server.createRecipe(SOUP)
  store.updateRecipes(() => [SOUP])
  const [{ id }] = await server.listRecipes()
  await store.change({ type: 'aisle', name: 'Milk', aisle: 'dairy' })
  await store.change({ type: 'generate', recipeIds: [id], mode: 'append', seen: [] })
  await store.change({ type: 'cooked', recipeId: id })
  expect(names()).toEqual(['Leek'])
  expect(store.view().household).toBeNull()
  expect(localStorage.getItem('gg.synced')).toBeNull() // no owner: nothing kept
})

it('leaves nothing on the device after signing out, even if an answer still comes in', async () => {
  const poll = store.poll()
  store.forget()
  await poll
  expect(localStorage.getItem('gg.synced')).toBeNull()
})

it('only the server saying no is a refusal', () => {
  const status = (n: number) => Object.assign(new Error(), { status: n })
  expect([404, 409].map(status).every(isRefusal)).toBe(true)
  expect([429, 503].map(status).some(isRefusal)).toBe(false)
  expect(isRefusal(null)).toBe(false)
})
