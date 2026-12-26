// The whole app with no signal, as in a shop: what still works, what is sent later, and what asks for a connection.
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POLL_MS } from './App'
import { fail, fakeApi, type ApiState } from './test/fakeApi'
import { CFG, fakeLocation, json, jwt, saveTokens } from './test/fakes'
import type { ListItem, Recipe } from './types'

const PASTA: Recipe = {
  id: 'p',
  title: 'Pasta',
  servings: 2,
  notes: '',
  ingredients: [
    { name: 'Spaghetti', quantity: 500, unit: 'g' },
    { name: 'Garlic', quantity: 3, unit: 'cloves' },
  ],
}
const item = (id: string, name: string, over: Partial<ListItem> = {}): ListItem => ({
  id, name, quantity: null, unit: '', checked: false, recipes: [], ...over,
})
const MILK = item('m1', 'Milk')
const EGGS = item('e1', 'Eggs', { quantity: 6 })

const tab = (name: RegExp) => within(screen.getByRole('navigation')).getByRole('button', { name })
const rows = () => screen.queryAllByRole('listitem').map((li) => li.querySelector('.item-name')?.textContent)
const row = (name: string) => screen.getAllByRole('listitem').find((li) => li.querySelector('.item-name')?.textContent === name)!
const tick = (name: string) => within(row(name)).getByRole('checkbox')
const onServer = (state: ApiState) => state.items.map((i) => `${i.name}${i.checked ? ' ✓' : ''}`).sort()
const toast = () => screen.findByText('You need a connection for this. Try again when you have signal.')

beforeEach(() => {
  fakeLocation('http://localhost/')
  saveTokens({ idToken: jwt({ sub: 'alice', email: 'me@example.com' }) })
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => vi.useRealTimers())

/** Open the app from scratch, as after closing it: only what's stored on the device is left. */
async function open() {
  cleanup()
  vi.resetModules()
  const { default: FreshApp } = await import('./App')
  render(<FreshApp />)
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
}
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))

/** Use the app once with a connection, lose it, and open the app again. */
async function openWithoutSignal(initial: Partial<ApiState>, overrides: Parameters<typeof fakeApi>[1] = {}) {
  const api = fakeApi(initial, overrides)
  await open()
  await screen.findByText(initial.recipes?.length ? initial.recipes[0].title : 'No recipes yet.')
  api.state.signal = 'down'
  const user = await open()
  await screen.findByRole('navigation')
  return { ...api, user }
}
async function signalBack(state: ApiState) {
  state.signal = 'up'
  await act(async () => window.dispatchEvent(new Event('online')))
}
const add = (user: Awaited<ReturnType<typeof open>>, text: string) =>
  user.type(screen.getByPlaceholderText('Add an item, e.g. 2 lemons'), `${text}{enter}`)

describe('opened with no signal', () => {
  it('shows the list and recipes from last time, and says it is offline', async () => {
    const { user } = await openWithoutSignal({ recipes: [PASTA], items: [MILK, EGGS] })
    expect(await screen.findByText('Pasta')).toBeInTheDocument()
    expect(await screen.findByText('Offline. Changes to your list are saved on this phone.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await user.click(tab(/List/))
    expect(rows().sort()).toEqual(['Eggs', 'Milk'])
  })

  it('adds, ticks, removes and moves items, keeps that when closed, and sends it once the signal is back', async () => {
    const { state, user } = await openWithoutSignal({ items: [MILK, EGGS] })
    await user.click(tab(/List/))
    await user.click(tick('Milk'))
    await user.click(screen.getByRole('button', { name: 'Remove Eggs' }))
    await add(user, '2 lemons')
    await add(user, 'Bread')
    await user.click(tick('Bread'))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Move lemons to another aisle' }), 'produce')
    expect(screen.getByText('1 to buy · 2 in the basket')).toBeInTheDocument()
    expect(screen.getByText('Offline. 6 changes will be sent when you have signal.')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(onServer(state)).toEqual(['Eggs', 'Milk'])

    const later = await open() // still no signal
    await later.click(await screen.findByRole('button', { name: /List/ }))
    expect(screen.getByText('1 to buy · 2 in the basket')).toBeInTheDocument()
    expect(rows().sort()).toEqual(['Bread', 'Milk', 'lemons'])

    await signalBack(state)
    await waitFor(() => expect(onServer(state)).toEqual(['Bread ✓', 'Milk ✓', 'lemons']))
    await waitFor(() => expect(state.household.aisles).toEqual({ lemons: 'produce' }))
    await waitFor(() => expect(screen.queryByText(/^Offline/)).not.toBeInTheDocument())
    expect(rows().sort()).toEqual(['Bread', 'Milk', 'lemons'])
  })

  it('makes a list from saved recipes, to tick off right away', async () => {
    const { state, user } = await openWithoutSignal({ recipes: [PASTA], items: [MILK] })
    await user.click(await screen.findByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'New list (1)' }))
    await user.click(tab(/List/))
    expect(await screen.findByRole('heading', { name: 'Shopping list' })).toBeInTheDocument()
    expect(rows()).toEqual(['Garlic', 'Spaghetti'])
    await user.click(tick('Garlic'))
    state.items.push(item('t1', 'Tea')) // meanwhile, on the other phone

    await signalBack(state)
    await waitFor(() => expect(onServer(state)).toEqual(['Garlic ✓', 'Spaghetti', 'Tea']))
    await waitFor(() => expect(rows().sort()).toEqual(['Garlic', 'Spaghetti', 'Tea']))
    expect(state.household.toCook).toEqual(['p'])
  })

  it('clears only what was on the list then, not what someone else added meanwhile', async () => {
    const { state, user } = await openWithoutSignal({ items: [MILK, EGGS] })
    await user.click(tab(/List/))
    await user.click(screen.getByRole('button', { name: 'Clear whole list' }))
    expect(screen.getByText('Your list is empty.')).toBeInTheDocument()
    state.items.push(item('t1', 'Tea'))
    await signalBack(state)
    await waitFor(() => expect(rows()).toEqual(['Tea']))
    expect(onServer(state)).toEqual(['Tea'])
  })

  it('sends changes by itself even if the phone never says it is back online', async () => {
    const { state, user } = await openWithoutSignal({ items: [MILK] })
    await user.click(tab(/List/))
    await user.click(tick('Milk'))
    state.signal = 'up'
    await wait(POLL_MS)
    await waitFor(() => expect(onServer(state)).toEqual(['Milk ✓']))
  })

  it('an item someone else removed meanwhile just goes', async () => {
    const { state, user } = await openWithoutSignal({ items: [MILK, EGGS] }, {
      [`PATCH ${CFG.apiUrl}list/items/:id`]: () => json({ error: 'Item not found', code: 'item_not_found' }, 404),
    })
    await user.click(tab(/List/))
    await user.click(tick('Milk'))
    state.items = [EGGS]
    await signalBack(state)
    await waitFor(() => expect(rows()).toEqual(['Eggs']))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it("keeps changes when the server has a bad moment as the signal returns", async () => {
    let broken = true
    const { state, user } = await openWithoutSignal({ items: [MILK] }, {
      [`POST ${CFG.apiUrl}list/items`]: (_u, init) => {
        if (broken) return fail(503)()
        const added = { ...JSON.parse(String(init.body)), checked: false, recipes: [] }
        state.items.push(added)
        return json(added, 201)
      },
    })
    await user.click(tab(/List/))
    await add(user, 'Bread')
    await signalBack(state)
    expect(rows().sort()).toEqual(['Bread', 'Milk'])
    broken = false
    await wait(POLL_MS)
    await waitFor(() => expect(onServer(state)).toEqual(['Bread', 'Milk']))
  })
})

describe('signal lost or too weak while the app is open', () => {
  it('a tick stays and is sent later', async () => {
    const { state } = fakeApi({ items: [MILK] })
    const user = await open()
    await user.click(await screen.findByRole('button', { name: /List/ }))
    state.signal = 'down'
    await user.click(tick('Milk'))
    await wait(500)
    expect(tick('Milk')).toBeChecked()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await signalBack(state)
    await waitFor(() => expect(onServer(state)).toEqual(['Milk ✓']))
  })

  it('says so as soon as the phone loses its signal', async () => {
    fakeApi()
    await open()
    await screen.findByText('No recipes yet.')
    act(() => void window.dispatchEvent(new Event('offline')))
    expect(screen.getByText(/^Offline/)).toBeInTheDocument()
  })

  it('requests nobody answers are given up on, and the app opens with what it has', async () => {
    const { state } = fakeApi({ items: [MILK] })
    await open()
    await screen.findByText('No recipes yet.')
    state.signal = 'hanging'
    const user = await open()
    await wait(3_000) // the config
    await user.click(await screen.findByRole('button', { name: /List/ }))
    await add(user, 'Bread')
    expect(rows().sort()).toEqual(['Bread', 'Milk'])
    await wait(12_000)
    expect(screen.getByText('Offline. 1 change will be sent when you have signal.')).toBeInTheDocument()
  })
})

describe('things that need a connection say so', () => {
  it('saving a recipe: the form stays as it was', async () => {
    const { user } = await openWithoutSignal({})
    await user.click(await screen.findByRole('button', { name: 'Add your first recipe' }))
    await user.type(screen.getByPlaceholderText('e.g. Chicken curry'), 'Soup')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await toast()).toHaveAttribute('role', 'status')
    expect(screen.getByDisplayValue('Soup')).toBeInTheDocument()
    await wait(6_000)
    expect(screen.queryByText(/You need a connection/)).not.toBeInTheDocument()
  })

  it.each([
    ['a new invite code', async (user: Awaited<ReturnType<typeof open>>) => user.click(screen.getByRole('button', { name: 'New code' }))],
    ['deleting the account', async (user) => user.click(screen.getByRole('button', { name: 'Delete my account' }))],
    ['the recipe language', async (user) => user.selectOptions(screen.getByRole('combobox', { name: 'Recipe language' }), '🇵🇱 Polski')],
    ['joining a household', async (user) => {
      await user.type(screen.getByPlaceholderText('ABCDE-FGH23'), 'XYZ23-ABCDE')
      await user.click(screen.getByRole('button', { name: 'Join' }))
    }],
  ] as [string, (user: Awaited<ReturnType<typeof open>>) => Promise<void>][])('%s', async (_what, act_) => {
    const { user } = await openWithoutSignal({ household: { householdId: 'h1', inviteCode: 'ABCDEFGH23', recipeLanguage: 'en' } })
    await user.click(tab(/Settings/))
    await act_(user)
    expect(await toast()).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('signing out: stays signed in, with the changes still waiting', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const { user } = await openWithoutSignal({})
    await user.click(tab(/Settings/))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    expect(await toast()).toBeInTheDocument()
    expect(localStorage.getItem('gg.tokens')).not.toBeNull()
  })

  it('signing out while changes are still waiting asks first', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { user } = await openWithoutSignal({ items: [MILK] })
    await user.click(tab(/List/))
    await user.click(tick('Milk'))
    await user.click(tab(/Settings/))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(expect.stringContaining('1 change hasn’t been sent yet')))
    expect(localStorage.getItem('gg.tokens')).not.toBeNull()
  })

  it('signing in', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    localStorage.clear()
    fakeApi()
    const user = await open()
    await user.click(await screen.findByRole('button', { name: 'Continue with Google' }))
    expect(await toast()).toBeInTheDocument()
    expect(window.location.assign).not.toHaveBeenCalled()
  })

  it('refreshing: keeps showing what is saved', async () => {
    const { user } = await openWithoutSignal({ items: [MILK] })
    await user.click(tab(/List/))
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await toast()).toBeInTheDocument()
    expect(rows()).toEqual(['Milk'])
  })
})

describe('items added offline in earlier versions, which kept them apart', () => {
  const STRANDED = JSON.stringify({
    recipes: [{ ...PASTA, id: 'local' }],
    items: [item('l1', 'Bread'), item('l2', 'Cheese', { checked: true })],
    aisles: {},
    toCook: [],
  })

  it('offers to add them to the household list', async () => {
    localStorage.setItem('gg.local', STRANDED)
    const { state } = fakeApi({ items: [MILK] }, {
      [`POST ${CFG.apiUrl}recipes`]: (_u, init) => {
        const saved = { ...JSON.parse(String(init.body)), id: 'r9' }
        state.recipes.push(saved)
        return json(saved, 201)
      },
    })
    const user = await open()
    expect(await screen.findByText('Found on this phone, added while you had no signal: Bread, Pasta')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add to my household' }))
    await waitFor(() => expect(onServer(state)).toEqual(['Bread', 'Milk']))
    await waitFor(() => expect(state.recipes.map((r) => r.title)).toEqual(['Pasta']))
    expect(screen.queryByText(/Found on this phone/)).not.toBeInTheDocument()
    expect(localStorage.getItem('gg.local')).toBeNull()
  })

  it('keeps a recipe that could not be saved, to try again', async () => {
    localStorage.setItem('gg.local', STRANDED)
    let answer = fail(409, 'Too many recipes')
    const { state } = fakeApi({}, { [`POST ${CFG.apiUrl}recipes`]: () => answer() })
    const user = await open()
    await user.click(await screen.findByRole('button', { name: 'Add to my household' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many recipes')
    expect(screen.getByText('Found on this phone, added while you had no signal: Pasta')).toBeInTheDocument()
    await waitFor(() => expect(onServer(state)).toEqual(['Bread']))
    answer = () => { throw new TypeError('Failed to fetch') }
    await user.click(screen.getByRole('button', { name: 'Add to my household' }))
    expect(await toast()).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem('gg.local')!).recipes).toHaveLength(1)
  })

  it('can discard them', async () => {
    localStorage.setItem('gg.local', STRANDED)
    const { state } = fakeApi({ items: [MILK] })
    const user = await open()
    await user.click(await screen.findByRole('button', { name: 'Discard' }))
    expect(screen.queryByText(/Found on this phone/)).not.toBeInTheDocument()
    expect(localStorage.getItem('gg.local')).toBeNull()
    expect(onServer(state)).toEqual(['Milk'])
  })
})

it('a phone that has never loaded this version online asks for a connection instead of showing an empty app', async () => {
  const { state } = fakeApi({ items: [MILK] })
  state.signal = 'down'
  const user = await open()
  expect(await screen.findByText('Connect to the internet once to load your list.')).toBeInTheDocument()
  expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
  state.signal = 'up'
  await user.click(screen.getByRole('button', { name: 'Try again' }))
  await user.click(await screen.findByRole('button', { name: /List/ }))
  await waitFor(() => expect(rows()).toEqual(['Milk']))
})

it("another person signing in on this phone never sees the last one's list or sends their changes", async () => {
  const { state, user } = await openWithoutSignal({ items: [MILK] })
  await user.click(tab(/List/))
  await add(user, 'Bread')
  saveTokens({ idToken: jwt({ sub: 'bob', email: 'bob@example.com' }) })
  state.items = []
  state.signal = 'up'
  const bob = await open()
  await bob.click(await screen.findByRole('button', { name: /List/ }))
  expect(await screen.findByText('Your list is empty.')).toBeInTheDocument()
  await wait(POLL_MS)
  expect(state.items).toEqual([])
})
