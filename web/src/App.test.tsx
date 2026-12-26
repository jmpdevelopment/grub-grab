import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POLL_MS } from './App'
import { fail, fakeApi } from './test/fakeApi'
import { CFG, fakeFetch, fakeLocation, json, jwt, saveTokens } from './test/fakes'
import type { Recipe } from './types'

// config.ts caches the config per page load; give every test a fresh page.
beforeEach(() => vi.resetModules())

async function renderApp() {
  const { default: FreshApp } = await import('./App')
  const user = userEvent.setup()
  render(<FreshApp />)
  return user
}

const tab = (name: RegExp) => within(screen.getByRole('navigation')).getByRole('button', { name })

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

describe('local mode (no config.json)', () => {
  beforeEach(() => {
    fakeFetch({ 'GET /config.json': () => new Response('', { status: 404 }) })
  })

  it('shows a loading screen, then recipes', async () => {
    const { default: FreshApp } = await import('./App')
    render(<FreshApp />)
    expect(screen.getByText('Loading…')).toBeInTheDocument()
    expect(await screen.findByText('No recipes yet.')).toBeInTheDocument()
  })

  it('runs the whole flow: add, edit, list, shop, clear', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const user = await renderApp()

    // Add two recipes.
    await user.click(await screen.findByRole('button', { name: 'Add your first recipe' }))
    await user.type(screen.getByPlaceholderText('e.g. Chicken curry'), 'Pasta')
    await user.type(screen.getAllByPlaceholderText('Ingredient')[0], 'Garlic')
    await user.type(screen.getAllByPlaceholderText('Qty')[0], '3')
    await user.type(screen.getAllByPlaceholderText('Unit')[0], 'cloves')
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await user.click(screen.getByRole('button', { name: '+ New' }))
    await user.type(screen.getByPlaceholderText('e.g. Chicken curry'), 'Curry')
    await user.click(screen.getByRole('button', { name: 'Paste a list' }))
    await user.type(screen.getByPlaceholderText(/One per line/), '4 cloves garlic{enter}1 kg rice')
    await user.click(screen.getByRole('button', { name: 'Add these' }))
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      expect.stringContaining('Curry'),
      expect.stringContaining('Pasta'),
    ])

    // Rename one; it re-sorts.
    await user.click(screen.getByText('Pasta'))
    await user.clear(screen.getByPlaceholderText('e.g. Chicken curry'))
    await user.type(screen.getByPlaceholderText('e.g. Chicken curry'), 'Aglio')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Aglio')

    // Build the list from both.
    for (const box of screen.getAllByRole('checkbox')) await user.click(box)
    await user.click(screen.getByRole('button', { name: 'Make list (2)' }))
    await waitFor(() => expect(tab(/List/)).toHaveTextContent('List (2)'))
    expect(screen.getByRole('heading', { name: 'Recipes' })).toBeInTheDocument() // stays on the recipes
    await user.click(tab(/List/))
    expect(screen.getByRole('heading', { name: 'Shopping list' })).toBeInTheDocument()
    expect(tab(/List/)).toHaveTextContent('List (2)')
    expect(screen.getByText('7 cloves')).toBeInTheDocument()

    // Shop.
    await user.click(screen.getByText('Garlic'))
    expect(screen.getByText('1 to buy · 1 in the basket')).toBeInTheDocument()
    await user.type(screen.getByPlaceholderText('Add an item, e.g. 2 lemons'), '2 lemons{enter}')
    expect(screen.getByText('lemons')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Remove lemons' }))
    expect(screen.queryByText('lemons')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear ticked' }))
    expect(screen.queryByText('Garlic')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(screen.getByText('rice')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Clear whole list' }))
    expect(screen.getByText('Your list is empty.')).toBeInTheDocument()
    expect(tab(/List/)).toHaveTextContent(/^.?List$/u)

    // Delete a recipe.
    await user.click(tab(/Recipes/))
    await user.click(screen.getByText('Curry'))
    await user.click(screen.getByRole('button', { name: 'Delete recipe' }))
    expect(screen.getAllByRole('listitem')).toHaveLength(1)

    // Data survives a reload.
    expect(JSON.parse(localStorage.getItem('gg.local')!).recipes.map((r: Recipe) => r.title)).toEqual(['Aglio'])
  })

  it('keeps the selection screen if making a list fails', async () => {
    localStorage.setItem('gg.local', JSON.stringify({ recipes: [PASTA], items: [] }))
    const user = await renderApp()
    await user.click(await screen.findByRole('checkbox'))
    // The recipe disappears from storage behind the app's back (e.g. another tab deleted it).
    localStorage.setItem('gg.local', JSON.stringify({ recipes: [], items: [] }))
    await user.click(screen.getByRole('button', { name: 'Make list (1)' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('That recipe no longer exists. Pull down to refresh.')
    expect(screen.getByRole('heading', { name: 'Recipes' })).toBeInTheDocument()
    await user.click(screen.getByRole('alert'))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    ['Add to list', 'List (3)'], // rice, spaghetti and garlic
    ['New list (1)', 'List (2)'], // spaghetti and garlic
  ])('stays on the recipes after "%s"', async (button, listTab) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const item = { id: 'i', name: 'Rice', quantity: 1, unit: 'kg', checked: false }
    localStorage.setItem('gg.local', JSON.stringify({ recipes: [PASTA], items: [item] }))
    const user = await renderApp()
    await user.click(await screen.findByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(tab(/List/)).toHaveTextContent(listTab))
    await waitFor(() => expect(screen.queryByRole('button', { name: button })).not.toBeInTheDocument())
    expect(screen.getByRole('heading', { name: 'Recipes' })).toBeInTheDocument()
  })

  it('cancels editing without saving', async () => {
    const user = await renderApp()
    await user.click(await screen.findByRole('button', { name: '+ New' }))
    await user.type(screen.getByPlaceholderText('e.g. Chicken curry'), 'Draft')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByText('No recipes yet.')).toBeInTheDocument()
  })

  it('has no account to delete in local mode', async () => {
    const user = await renderApp()
    await user.click(await screen.findByRole('button', { name: /Settings/ }))
    expect(screen.queryByRole('button', { name: 'Delete my account' })).not.toBeInTheDocument()
  })

  it('shows local mode in settings', async () => {
    const user = await renderApp()
    await user.click(await screen.findByRole('button', { name: /Settings/ }))
    expect(screen.getByText('Local mode')).toBeInTheDocument()
  })

  it('pull to refresh switches to a newly deployed version instead of reloading data', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    // The browser's service worker objects (jsdom has none): a new version has finished installing.
    const newVersion = { state: 'activated', addEventListener: vi.fn() }
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: {},
        addEventListener: vi.fn(),
        getRegistration: async () => ({ update: async () => {}, installing: null, waiting: newVersion }),
      },
    })
    try {
      await renderApp()
      await screen.findByText('No recipes yet.')
      await act(async () => {
        fireEvent.touchStart(window, { touches: [{ clientY: 0 }] })
        fireEvent.touchMove(window, { touches: [{ clientY: 400 }] })
        fireEvent.touchEnd(window, { touches: [] })
      })
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1))
    } finally {
      delete (navigator as { serviceWorker?: unknown }).serviceWorker
      vi.unstubAllGlobals()
    }
  })

  it('does not poll in local mode', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const { fn } = fakeFetch({ 'GET /config.json': () => new Response('', { status: 404 }) })
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: /List/ }))
      act(() => vi.advanceTimersByTime(POLL_MS * 3))
      expect(fn).toHaveBeenCalledTimes(1) // just the config
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('languages', () => {
  beforeEach(() => {
    fakeLocation('http://localhost/')
  })

  it('switches language from the flag drop-down on the sign-in screen, and remembers it', async () => {
    fakeApi()
    const user = await renderApp()
    expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('en')

    await user.selectOptions(screen.getByRole('combobox', { name: 'Language' }), '🇵🇱 Polski')
    expect(screen.getByRole('button', { name: 'Kontynuuj z Google' })).toBeInTheDocument()
    expect(screen.getByText('Z przepisów prosto na listę zakupów.')).toBeInTheDocument()
    expect(document.documentElement.lang).toBe('pl')
    expect(localStorage.getItem('gg.lang')).toBe('pl')
  })

  it("starts in the browser's language", async () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['lt-LT', 'en'])
    fakeApi()
    await renderApp()
    expect(await screen.findByRole('button', { name: 'Tęsti su Google' })).toBeInTheDocument()
  })

  it('still works when the browser blocks storage', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    fakeApi()
    const user = await renderApp()
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Language' }), '🇱🇹 Lietuvių')
    expect(screen.getByRole('button', { name: 'Tęsti su Google' })).toBeInTheDocument()
  })

  describe('signed in', () => {
    beforeEach(() => saveTokens({ idToken: jwt({ email: 'me@example.com' }) }))

    it("uses the language saved on the person's account, wherever they sign in", async () => {
      const { calls } = fakeApi({ household: { householdId: 'h1', inviteCode: 'ABCDEFGH23', language: 'lt' } })
      await renderApp()
      expect(await screen.findByRole('heading', { name: 'Receptai' })).toBeInTheDocument()
      expect(localStorage.getItem('gg.lang')).toBe('lt')
      expect(calls.some((c) => c.method === 'PATCH')).toBe(false) // nothing to save: it came from the account
    })

    it('saves a new choice to the account', async () => {
      const { state } = fakeApi({ household: { householdId: 'h1', inviteCode: 'ABCDEFGH23', language: 'en' } })
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: /Settings/ }))
      await user.selectOptions(screen.getByRole('combobox', { name: 'Language' }), '🇵🇱 Polski')
      await waitFor(() => expect(state.household.language).toBe('pl'))
      expect(tab(/Ustawienia/)).toBeInTheDocument()
    })

    it('a language that fails to save to the account still applies here', async () => {
      fakeApi({}, { [`PATCH ${CFG.apiUrl}me`]: fail(503) })
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: /Settings/ }))
      await user.selectOptions(screen.getByRole('combobox', { name: 'Language' }), '🇱🇹 Lietuvių')
      expect(await screen.findByRole('heading', { name: 'Nustatymai' })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('anyone in the household can change its recipe language, which sets the starter tags', async () => {
      const { state } = fakeApi({ household: { householdId: 'h1', inviteCode: 'ABCDEFGH23', recipeLanguage: 'en' } })
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: /Settings/ }))
      const recipeLanguage = screen.getByRole('combobox', { name: 'Recipe language' })
      expect(recipeLanguage).toHaveValue('en')
      await user.selectOptions(recipeLanguage, '🇵🇱 Polski')
      await waitFor(() => expect(state.household.recipeLanguage).toBe('pl'))
      expect(recipeLanguage).toHaveValue('pl')
      expect(screen.getByRole('combobox', { name: 'Language' })).toHaveValue('en') // the app itself stays English

      await user.click(tab(/Recipes/))
      await user.click(screen.getByRole('button', { name: 'Add your first recipe' }))
      expect(screen.getByRole('button', { name: '+ zupa' })).toBeInTheDocument()
    })

    it("shows why the recipe language couldn't be changed", async () => {
      fakeApi(
        { household: { householdId: 'h1', inviteCode: 'ABCDEFGH23', recipeLanguage: 'en' } },
        { [`PUT ${CFG.apiUrl}household/recipe-language`]: () => json({ error: 'Unknown language', code: 'language_invalid' }, 400) },
      )
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: /Settings/ }))
      await user.selectOptions(screen.getByRole('combobox', { name: 'Recipe language' }), '🇱🇹 Lietuvių')
      expect(await screen.findByRole('alert')).toHaveTextContent('That language isn’t available.')
      expect(screen.getByRole('combobox', { name: 'Recipe language' })).toHaveValue('en')
    })

    it('a new household starts with its creator\'s language', async () => {
      localStorage.setItem('gg.lang', 'lt')
      const { state } = fakeApi({ household: { householdId: null, inviteCode: null } })
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: 'Sukurti namų ūkį' }))
      await waitFor(() => expect(state.household.recipeLanguage).toBe('lt'))
    })
  })

  it('shows the whole app and server messages in the chosen language', async () => {
    localStorage.setItem('gg.lang', 'pl')
    saveTokens({ idToken: jwt({ email: 'me@example.com' }) })
    fakeApi(
      { recipes: [PASTA] },
      { [`POST ${CFG.apiUrl}household/join`]: () => json({ error: 'Invite code not found', code: 'invite_code_not_found' }, 404) },
    )
    vi.spyOn(window, 'confirm').mockReturnValue(true) // joining from Settings asks first
      const user = await renderApp()
    expect(await screen.findByText('2 składniki · porcje: 2')).toBeInTheDocument()
    await user.click(tab(/Ustawienia/))
    expect(screen.getByRole('combobox', { name: 'Język' })).toHaveValue('pl')
    await user.type(screen.getByLabelText('Kod zaproszenia'), 'NOPEN-OPE23')
    await user.click(screen.getByRole('button', { name: 'Dołącz' }))
    expect(await screen.findByText('Nie znaleziono kodu zaproszenia')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: 'Język' }), '🇬🇧 English')
    expect(tab(/Settings/)).toBeInTheDocument()
  })
})

describe('cloud mode', () => {
  beforeEach(() => {
    fakeLocation('http://localhost/')
  })

  describe('signing in', () => {
    it('asks you to sign in, then redirects to Google via Cognito', async () => {
      const { calls } = fakeApi()
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: 'Continue with Google' }))
      // Sign-in hashes the PKCE verifier asynchronously before redirecting.
      await waitFor(() => expect(window.location.assign).toHaveBeenCalled())
      const url = new URL((window.location.assign as unknown as { mock: { calls: string[][] } }).mock.calls[0][0])
      expect(url.origin + url.pathname).toBe('https://auth.example.com/oauth2/authorize')
      expect(url.searchParams.get('identity_provider')).toBe('Google')
      expect(calls.map((c) => c.url.pathname)).toEqual(['/config.json'])
    })

    it('completes the redirect back from Cognito and loads data', async () => {
      fakeLocation('http://localhost/?code=xyz')
      sessionStorage.setItem('gg.pkce', 'v')
      fakeApi(
        { recipes: [PASTA] },
        {
          [`POST ${CFG.cognitoDomain}/oauth2/token`]: () =>
            json({ id_token: jwt({ email: 'a@b.c' }), access_token: 'tok', refresh_token: 'r', expires_in: 3600 }),
        },
      )
      await renderApp()
      expect(await screen.findByText('Pasta')).toBeInTheDocument()
    })

    it('tells someone their sign-up request is waiting for approval', async () => {
      fakeLocation('http://localhost/?error_description=PreSignUp+failed+with+error+ACCESS_PENDING.+&error=invalid_request')
      fakeApi()
      await renderApp()
      expect(await screen.findByText(/Your request to join has been sent/)).toHaveClass('notice')
      expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    })

    it('links to the privacy policy from the sign-in screen', async () => {
      fakeApi()
      await renderApp()
      expect(await screen.findByRole('link', { name: 'Privacy policy' })).toHaveAttribute('href', '/privacy.html')
    })

    it('shows why sign-in failed', async () => {
      fakeLocation('http://localhost/?code=bad')
      fakeApi({}, { [`POST ${CFG.cognitoDomain}/oauth2/token`]: fail(400) })
      await renderApp()
      expect(await screen.findByText('Sign-in failed (400)')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    })

    it('goes back to sign-in when the API rejects the session', async () => {
      saveTokens()
      fakeApi({}, { [`GET ${CFG.apiUrl}recipes`]: () => json({ message: 'Unauthorized' }, 401) })
      await renderApp()
      expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
    })
  })

  describe('signed in', () => {
    beforeEach(() => saveTokens({ idToken: jwt({ email: 'me@example.com' }) }))

    it('opens offline with an expired session, instead of asking to sign in (which needs a connection)', async () => {
      saveTokens({ idToken: jwt({ email: 'me@example.com' }), expiresAt: Date.now() - 1 })
      fakeApi({}, { [`POST ${CFG.cognitoDomain}/oauth2/token`]: () => Promise.reject(new TypeError('Failed to fetch')) })
      await renderApp()
      expect(await screen.findByRole('alert')).toHaveTextContent('No connection.')
      expect(screen.queryByRole('button', { name: 'Continue with Google' })).not.toBeInTheDocument()
      expect(localStorage.getItem('gg.tokens')).not.toBeNull() // still signed in for when the signal is back
    })

    it('recipes picked for a list wait under "To cook" until unticked, and the household keeps it', async () => {
      const SOUP: Recipe = { id: 's', title: 'Soup', servings: null, notes: '', ingredients: [{ name: 'Leek', quantity: 1, unit: '' }] }
      const { state } = fakeApi({ recipes: [PASTA, SOUP] })
      const user = await renderApp()
      await user.click(within(await screen.findByText('Pasta').then((el) => el.closest('li')!)).getByRole('checkbox'))
      await user.click(screen.getByRole('button', { name: 'Make list (1)' }))
      expect(within(screen.getByRole('region', { name: 'To cook' })).getByText('Pasta')).toBeInTheDocument()
      expect(state.household.toCook).toEqual(['p'])

      await user.click(screen.getByRole('checkbox', { name: 'To cook: Pasta' })) // cooked it
      expect(screen.queryByRole('region', { name: 'To cook' })).not.toBeInTheDocument()
      await waitFor(() => expect(state.household.toCook).toEqual([]))
    })

    it('if unticking fails, the recipe stays under "To cook"', async () => {
      fakeApi({ recipes: [PASTA], household: { householdId: 'h1', inviteCode: 'ABCDEFGH23', toCook: ['p'] } }, { [`DELETE ${CFG.apiUrl}household/to-cook/:id`]: fail() })
      const user = await renderApp()
      await user.click(await screen.findByRole('checkbox', { name: 'To cook: Pasta' }))
      await screen.findByRole('alert')
      expect(screen.getByRole('checkbox', { name: 'To cook: Pasta' })).toBeChecked()
    })

    describe('problem reports', () => {
      it('report a problem from Settings, with recent steps and the app version', async () => {
        const { state } = fakeApi({ recipes: [PASTA] })
        const user = await renderApp()
        await screen.findByText('Pasta')
        await user.click(tab(/Settings/))
        await user.click(screen.getByRole('button', { name: 'Report a problem' }))
        await user.click(screen.getByRole('button', { name: 'Something broke' }))
        await user.click(screen.getByRole('button', { name: 'Send' }))
        expect(await screen.findByText('Thanks, your report was sent.')).toBeInTheDocument()
        const [report] = state.feedback
        expect(report).toMatchObject({ kind: 'general', problems: ['broke'], client: { appVersion: 'test-version', screen: 'settings', language: 'en' } })
        const steps = report.journey as { type: string; name?: string; route?: string; status?: number }[]
        expect(steps.filter((s) => s.type === 'screen').map((s) => s.name)).toEqual(['loading', 'recipes', 'settings'])
        expect(steps).toContainEqual(expect.objectContaining({ type: 'api', route: 'GET /recipes', status: 200 }))
      })

      it('an AI import: report it from the editor, and its outcome is recorded on save', async () => {
        fakeLocation('http://localhost/')
        const { state } = fakeApi(
          {},
          {
            'GET /config.json': () => json({ ...CFG, aiImport: true }),
            [`POST ${CFG.apiUrl}recipes/import`]: () => json({ jobId: 'job7', remaining: 4 }, 202),
            [`GET ${CFG.apiUrl}recipes/import/job7`]: () =>
              json({ status: 'done', recipe: { title: 'Soup', servings: 2, link: 'https://e.com/soup', ingredients: [{ name: 'leek', quantity: 1, unit: '', aisle: 'produce' }] } }),
            [`POST ${CFG.apiUrl}recipes`]: () => json({ id: 'new', title: 'Soup', servings: 2, notes: '', ingredients: [] }, 201),
          },
        )
        const user = await renderApp()
        await user.click(await screen.findByRole('button', { name: 'Add your first recipe' }))
        await user.type(screen.getByLabelText('Link'), 'https://e.com/soup')
        await user.click(screen.getByRole('button', { name: '✨ Fill from link' }))
        await user.click(await screen.findByRole('button', { name: 'Something wrong? Report it' }))
        await user.click(screen.getByRole('button', { name: 'Wrong aisles' }))
        await user.click(screen.getByRole('checkbox', { name: 'leek' }))
        await user.click(screen.getByRole('button', { name: 'Send' }))
        await user.click(await screen.findByRole('button', { name: 'Close' }))
        expect(state.feedback[0]).toMatchObject({ kind: 'import', jobId: 'job7', problems: ['aisles'], marked: ['leek'], client: { screen: 'editor:new' } })
        await user.click(screen.getByRole('button', { name: 'Save' }))
        await waitFor(() => expect(state.feedback[1]).toMatchObject({ kind: 'outcome', jobId: 'job7', outcome: 'unchanged' }))
        expect(state.feedback[1]).not.toHaveProperty('journey')
      })

      it('unexpected server errors are reported by themselves, once', async () => {
        const { state } = fakeApi({}, { [`GET ${CFG.apiUrl}list`]: () => new Response('oops', { status: 502 }) })
        await renderApp()
        expect(await screen.findByRole('alert')).toHaveTextContent('502')
        await waitFor(() => expect(state.feedback).toHaveLength(1))
        expect(state.feedback[0]).toMatchObject({ kind: 'error', error: { code: 'request_failed', where: 'recipes' } })
        const steps = state.feedback[0].journey as { type: string; route?: string; status?: number }[]
        expect(steps).toContainEqual(expect.objectContaining({ type: 'api', route: 'GET /list', status: 502 }))
      })

      it('crashes and stray errors are reported too', async () => {
        const { state } = fakeApi()
        await renderApp()
        await screen.findByText('No recipes yet.')
        window.dispatchEvent(new ErrorEvent('error', { error: new TypeError('x is undefined'), message: 'x is undefined' }))
        window.dispatchEvent(new ErrorEvent('error', { message: 'Script error.' }))
        const rejection = new Event('unhandledrejection') as PromiseRejectionEvent
        Object.defineProperty(rejection, 'reason', { value: new RangeError('bad') })
        window.dispatchEvent(rejection)
        await waitFor(() => expect(state.feedback.map((f) => f.error?.code)).toEqual(['TypeError', 'unknown', 'RangeError']))
        expect(state.feedback.map((f) => f.error?.where)).toEqual(['window', 'window', 'promise'])
      })

      it('reports made offline are sent the next time the app opens', async () => {
        localStorage.setItem('gg.feedbackQueue', JSON.stringify([{ kind: 'general', problems: ['idea'] }]))
        const { state } = fakeApi()
        await renderApp()
        await waitFor(() => expect(state.feedback).toEqual([{ kind: 'general', problems: ['idea'] }]))
        expect(localStorage.getItem('gg.feedbackQueue')).toBeNull()
      })
    })

    it('shows the account, invite code, signs out and joins a household', async () => {
      const { calls } = fakeApi({ recipes: [PASTA] })
      const user = await renderApp()
      await screen.findByText('Pasta')
      await user.click(tab(/Settings/))
      expect(screen.getByText('me@example.com')).toBeInTheDocument()
      expect(screen.getByText('ABCDE-FGH23')).toBeInTheDocument()

      vi.spyOn(window, 'confirm').mockReturnValue(true)
      await user.click(screen.getByRole('button', { name: 'New code' }))
      expect(await screen.findByText('ROTAT-ED234')).toBeInTheDocument()

      await user.type(screen.getByPlaceholderText('ABCDE-FGH23'), 'xyz23-abcde')
      await user.click(screen.getByRole('button', { name: 'Join' }))
      expect(await screen.findByText('XYZ23-ABCDE')).toBeInTheDocument()
      expect(calls.find((c) => c.url.pathname === '/household/join')!.body).toEqual({ code: 'XYZ23ABCDE' })
      await user.click(tab(/Recipes/))
      expect(screen.getByText('Shared stew')).toBeInTheDocument()

      await user.click(tab(/Settings/))
      await user.click(screen.getByRole('button', { name: 'Sign out' }))
      expect(window.location.assign).toHaveBeenCalledWith(expect.stringContaining('https://auth.example.com/logout?'))
      expect(localStorage.getItem('gg.tokens')).toBeNull()
    })

    describe('first sign-in: start or join a household', () => {
      const NEW_USER = { household: { householdId: null, inviteCode: null } }
      const paths = (calls: { method: string; url: URL }[]) => calls.map((c) => `${c.method} ${c.url.pathname}`)

      it('welcomes a new user without loading any household data', async () => {
        const { calls } = fakeApi(NEW_USER)
        await renderApp()
        expect(await screen.findByRole('heading', { name: 'Welcome' })).toBeInTheDocument()
        expect(screen.getByText(/Signed in as me@example.com/)).toBeInTheDocument()
        expect(screen.queryByRole('navigation')).not.toBeInTheDocument()
        expect(paths(calls)).toEqual(['GET /config.json', 'GET /me', 'PATCH /me']) // a new account saves its language
      })

      it('starts a new household and lands on its empty recipe book', async () => {
        const { calls } = fakeApi(NEW_USER)
        const user = await renderApp()
        await user.click(await screen.findByRole('button', { name: 'Start a household' }))
        expect(await screen.findByText('No recipes yet.')).toBeInTheDocument()
        expect(paths(calls).filter((p) => p === 'POST /household')).toHaveLength(1)
        await user.click(tab(/Settings/))
        expect(screen.getByText('NEWHO-ME234')).toBeInTheDocument()
      })

      it("joins someone else's household instead, without creating one", async () => {
        const { calls } = fakeApi(NEW_USER)
        const user = await renderApp()
        await user.type(await screen.findByLabelText('Invite code'), 'xyz23 abcde')
        await user.click(screen.getByRole('button', { name: 'Join' }))
        expect(await screen.findByText('Shared stew')).toBeInTheDocument()
        expect(calls.find((c) => c.url.pathname === '/household/join')!.body).toEqual({ code: 'XYZ23ABCDE' })
        expect(paths(calls)).not.toContain('POST /household')
      })

      it('shows why starting or joining failed, and stays on the welcome screen', async () => {
        fakeApi(NEW_USER, {
          [`POST ${CFG.apiUrl}household`]: fail(503, 'Try again shortly'),
          [`POST ${CFG.apiUrl}household/join`]: fail(404, 'Invite code not found'),
        })
        const user = await renderApp()
        await user.click(await screen.findByRole('button', { name: 'Start a household' }))
        expect(await screen.findByText('Try again shortly')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: 'Start a household' })).toBeEnabled()

        await user.type(screen.getByLabelText('Invite code'), 'NOPEN-OPE23')
        await user.click(screen.getByRole('button', { name: 'Join' }))
        expect(await screen.findByText('Invite code not found')).toBeInTheDocument()
        expect(screen.getByRole('heading', { name: 'Welcome' })).toBeInTheDocument()
      })

      it('can sign out from the welcome screen', async () => {
        fakeApi(NEW_USER)
        const user = await renderApp()
        await user.click(await screen.findByRole('button', { name: 'Not you? Sign out' }))
        expect(window.location.assign).toHaveBeenCalledWith(expect.stringContaining('https://auth.example.com/logout?'))
      })
    })

    it("pull to refresh brings in the other person's changes", async () => {
      const { state } = fakeApi({ recipes: [PASTA] })
      await renderApp()
      await screen.findByText('Pasta')
      state.recipes = [...state.recipes, { id: 'n', title: 'Added on the other phone', servings: null, notes: '', ingredients: [] }]
      await act(async () => {
        fireEvent.touchStart(window, { touches: [{ clientY: 0 }] })
        fireEvent.touchMove(window, { touches: [{ clientY: 400 }] })
        fireEvent.touchEnd(window, { touches: [] })
      })
      expect(await screen.findByText('Added on the other phone')).toBeInTheDocument()
    })

    describe('sign-up approval (admins)', () => {
      const ADMIN = { householdId: 'h1', inviteCode: 'ABCDEFGH23', admin: true, pendingRequests: 2 }
      const WAITING = [
        { username: 'Google_1', email: 'anna@example.com', name: 'Anna', requestedAt: 1_794_130_000 },
        { username: 'Google_2', email: 'bot@spam.example', name: '', requestedAt: 1_794_131_000 },
      ]

      it('shows the count on the Settings tab and lets the admin approve people', async () => {
        const { calls } = fakeApi({ household: ADMIN, requests: WAITING })
        const user = await renderApp()
        expect(await screen.findByText('No recipes yet.')).toBeInTheDocument()
        expect(tab(/Settings/)).toHaveTextContent('Settings (2)')
        await user.click(tab(/Settings/))
        await user.click(await screen.findByRole('button', { name: 'Approve Anna' }))
        expect(calls.some((c) => c.method === 'POST' && c.url.pathname === '/admin/requests/Google_1/approve')).toBe(true)
        expect(tab(/Settings/)).toHaveTextContent('Settings (1)')
        await user.click(screen.getByRole('button', { name: 'Decline bot@spam.example' }))
        expect(tab(/Settings/)).toHaveTextContent(/^⚙️Settings$/)
      })

      it('pulling to refresh on Settings brings in a request that arrived meanwhile', async () => {
        const { state } = fakeApi({ household: { ...ADMIN, pendingRequests: 0 }, requests: [] })
        const user = await renderApp()
        await user.click(await screen.findByRole('button', { name: /Settings/ }))
        expect(await screen.findByText(/No one is waiting/)).toBeInTheDocument()
        state.requests = [WAITING[0]]
        state.household = { ...ADMIN, pendingRequests: 1 }
        await act(async () => {
          fireEvent.touchStart(window, { touches: [{ clientY: 0 }] })
          fireEvent.touchMove(window, { touches: [{ clientY: 400 }] })
          fireEvent.touchEnd(window, { touches: [] })
        })
        expect(await screen.findByRole('button', { name: 'Approve Anna' })).toBeInTheDocument()
        expect(tab(/Settings/)).toHaveTextContent('Settings (1)')
      })

      it('admins can decline everyone at once', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true)
        fakeApi({ household: ADMIN, requests: WAITING })
        const user = await renderApp()
        await user.click(await screen.findByRole('button', { name: /Settings/ }))
        await user.click(await screen.findByRole('button', { name: 'Decline all' }))
        expect(await screen.findByText(/No one is waiting/)).toBeInTheDocument()
      })

      it('is not shown to anyone else', async () => {
        const { calls } = fakeApi({ requests: WAITING })
        const user = await renderApp()
        await user.click(await screen.findByRole('button', { name: /Settings/ }))
        expect(screen.queryByText('Sign-up requests')).not.toBeInTheDocument()
        expect(calls.some((c) => c.url.pathname.startsWith('/admin'))).toBe(false)
      })
    })

    it('shows placeholders while recipes load, never a false "No recipes yet"', async () => {
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      // The recipes request is held back until we release it.
      fakeApi({ recipes: [PASTA] }, { [`GET ${CFG.apiUrl}recipes`]: async () => (await gate, json([PASTA])) })
      const user = await renderApp()
      expect(await screen.findByText('Loading recipes…')).toBeInTheDocument()
      expect(screen.queryByText('No recipes yet.')).not.toBeInTheDocument()
      await user.click(tab(/List/))
      expect(screen.getByText('Loading your list…')).toBeInTheDocument()
      expect(screen.queryByText('Your list is empty.')).not.toBeInTheDocument()
      await act(async () => release())
      expect(await screen.findByText('Your list is empty.')).toBeInTheDocument()
      await user.click(tab(/Recipes/))
      expect(screen.getByText('Pasta')).toBeInTheDocument()
      expect(screen.queryByText('Loading recipes…')).not.toBeInTheDocument()
    })

    it('offers "Fill from link" in the editor only when the deployment switches it on', async () => {
      fakeApi({}, {
        'GET /config.json': () => json({ ...CFG, aiImport: true }),
        [`POST ${CFG.apiUrl}recipes/import`]: () => json({ jobId: 'j1', remaining: 19 }, 202),
        [`GET ${CFG.apiUrl}recipes/import/j1`]: () =>
          json({ status: 'done', recipe: { title: 'Soup', servings: 2, link: 'https://e.com/soup', ingredients: [{ name: 'leek', quantity: 1, unit: '' }] } }),
      })
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: 'Add your first recipe' }))
      await user.type(screen.getByLabelText('Link'), 'https://e.com/soup')
      await user.click(screen.getByRole('button', { name: '✨ Fill from link' }))
      expect(await screen.findByDisplayValue('Soup')).toBeInTheDocument()
      expect(screen.getByDisplayValue('leek')).toBeInTheDocument()
    })

    it('has no "Fill from link" when the deployment leaves it off', async () => {
      fakeApi()
      const user = await renderApp()
      await user.click(await screen.findByRole('button', { name: 'Add your first recipe' }))
      await user.type(screen.getByLabelText('Link'), 'https://e.com/soup')
      expect(screen.queryByRole('button', { name: '✨ Fill from link' })).not.toBeInTheDocument()
    })

    it('deletes the account and returns to the sign-in screen, signed out', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      const { calls } = fakeApi({ recipes: [PASTA] })
      const user = await renderApp()
      await screen.findByText('Pasta')
      await user.click(tab(/Settings/))
      await user.click(screen.getByRole('button', { name: 'Delete my account' }))
      expect(await screen.findByText('Your account and its data have been deleted.')).toHaveClass('notice')
      expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument()
      expect(calls.some((c) => c.method === 'DELETE' && c.url.pathname === '/me')).toBe(true)
      expect(localStorage.getItem('gg.tokens')).toBeNull()
    })

    it('shows the app with an error banner if the account cannot be loaded', async () => {
      fakeApi({}, { [`GET ${CFG.apiUrl}me`]: fail(503, 'Service unavailable') })
      await renderApp()
      expect(await screen.findByRole('alert')).toHaveTextContent('Service unavailable')
      expect(screen.getByRole('navigation')).toBeInTheDocument()
    })

    it('shows a load error as a dismissable banner', async () => {
      fakeApi({}, { [`GET ${CFG.apiUrl}list`]: fail(503, 'Service unavailable') })
      const user = await renderApp()
      const banner = await screen.findByRole('alert')
      expect(banner).toHaveTextContent('Service unavailable')
      await user.click(banner)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('shows delete errors inside the editor and keeps the recipe', async () => {
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      fakeApi({ recipes: [PASTA] }, { [`DELETE ${CFG.apiUrl}recipes/:id`]: fail(500, 'Could not delete') })
      const user = await renderApp()
      await user.click(await screen.findByText('Pasta'))
      await user.click(screen.getByRole('button', { name: 'Delete recipe' }))
      expect(await screen.findByText('Could not delete')).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.getByText('Pasta')).toBeInTheDocument()
    })

    describe('list changes roll back when the server fails', () => {
      const ITEMS = [
        { id: 'i1', name: 'Garlic', quantity: 7, unit: 'cloves', checked: false, recipes: [] },
        { id: 'i2', name: 'Rice', quantity: 1, unit: 'kg', checked: true, recipes: [] },
      ]

      async function openList(overrides: Parameters<typeof fakeApi>[1]) {
        fakeApi({ items: structuredClone(ITEMS) }, overrides)
        const user = await renderApp()
        await screen.findByText('No recipes yet.')
        await user.click(tab(/List/))
        return user
      }

      it('untick', async () => {
        const user = await openList({ [`PATCH ${CFG.apiUrl}list/items/:id`]: fail() })
        await user.click(screen.getByText('Garlic'))
        await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
        expect(screen.getByText('1 to buy · 1 in the basket')).toBeInTheDocument()
        expect(within(screen.getAllByRole('list')[0]).getByText('Garlic')).toBeInTheDocument()
      })

      it('add', async () => {
        const user = await openList({ [`POST ${CFG.apiUrl}list/items`]: fail() })
        await user.type(screen.getByPlaceholderText('Add an item, e.g. 2 lemons'), 'Lemons{enter}')
        await screen.findByRole('alert')
        expect(screen.queryByText('Lemons')).not.toBeInTheDocument()
      })

      it('delete', async () => {
        const user = await openList({ [`DELETE ${CFG.apiUrl}list/items/:id`]: fail() })
        await user.click(screen.getByRole('button', { name: 'Remove Garlic' }))
        await screen.findByRole('alert')
        expect(screen.getByText('Garlic')).toBeInTheDocument()
      })

      it('clear', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true)
        const user = await openList({ [`DELETE ${CFG.apiUrl}list/items/:id`]: fail(), [`POST ${CFG.apiUrl}list/remove`]: fail() })
        await user.click(screen.getByRole('button', { name: 'Clear ticked' }))
        await screen.findByRole('alert')
        expect(screen.getByText('Rice')).toBeInTheDocument()
        await user.click(screen.getByRole('button', { name: 'Clear whole list' }))
        expect(screen.getByText('Garlic')).toBeInTheDocument()
      })

      it('moving an item to another aisle', async () => {
        const user = await openList({ [`PUT ${CFG.apiUrl}household/aisles`]: fail() })
        await user.selectOptions(screen.getByRole('combobox', { name: 'Move Garlic to another aisle' }), 'produce')
        await screen.findByRole('alert')
        expect(screen.queryByRole('heading', { name: 'Fruit & veg' })).not.toBeInTheDocument() // back where it was
        expect(screen.getByRole('combobox', { name: 'Move Garlic to another aisle' })).toHaveValue('other')
      })

      it('successful changes stick', async () => {
        const user = await openList({})
        await user.click(screen.getByText('Rice')) // untick
        await waitFor(() => expect(screen.getByText('2 to buy')).toBeInTheDocument())
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })
    })

    it('moves an item to another aisle, and the household remembers it', async () => {
      const { state } = fakeApi({ items: [{ id: 'i1', name: 'Tahini', quantity: null, unit: '', checked: false, recipes: [] }, { id: 'i2', name: 'Leek', quantity: null, unit: '', checked: false, recipes: [], aisle: 'produce' }] })
      const user = await renderApp()
      await screen.findByText('No recipes yet.')
      await user.click(tab(/List/))
      expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Fruit & veg', 'Other'])
      await user.selectOptions(screen.getByRole('combobox', { name: 'Move Tahini to another aisle' }), 'pantry')
      expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Fruit & veg', 'Dry goods & tins'])
      await waitFor(() => expect(state.household.aisles).toEqual({ tahini: 'pantry' }))
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    describe('syncing with the other phone', () => {
      beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
      afterEach(() => vi.useRealTimers())

      const listCalls = (calls: { method: string; url: URL }[]) =>
        calls.filter((c) => c.method === 'GET' && c.url.pathname === '/list').length

      it('polls while the list is open and visible', async () => {
        const { state, calls } = fakeApi()
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
        const { default: FreshApp } = await import('./App')
        render(<FreshApp />)
        await screen.findByText('No recipes yet.')
        await user.click(tab(/List/))
        const before = listCalls(calls)

        state.items = [{ id: 'x', name: 'Bread', quantity: null, unit: '', checked: false, recipes: [] }]
        await act(async () => vi.advanceTimersByTime(POLL_MS))
        expect(await screen.findByText('Bread')).toBeInTheDocument()
        expect(listCalls(calls)).toBe(before + 1)

        // Hidden tab: no polling.
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        await act(async () => vi.advanceTimersByTime(POLL_MS * 2))
        expect(listCalls(calls)).toBe(before + 1)

        // Coming back to the app syncs immediately.
        visibility.mockReturnValue('visible')
        state.items = []
        await act(async () => document.dispatchEvent(new Event('visibilitychange')))
        await waitFor(() => expect(screen.getByText('Your list is empty.')).toBeInTheDocument())

        // Leaving the list tab stops polling.
        await user.click(tab(/Recipes/))
        const after = listCalls(calls)
        await act(async () => vi.advanceTimersByTime(POLL_MS * 3))
        expect(listCalls(calls)).toBe(after)
      })

      it('ignores polling errors quietly', async () => {
        let failNow = false
        const { state } = fakeApi(
          { items: [{ id: 'x', name: 'Bread', quantity: null, unit: '', checked: false, recipes: [] }] },
          { [`GET ${CFG.apiUrl}list`]: () => (failNow ? json({ error: 'down' }, 500) : json(state.items)) },
        )
        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
        const { default: FreshApp } = await import('./App')
        render(<FreshApp />)
        await screen.findByText('No recipes yet.')
        await user.click(tab(/List/))
        failNow = true
        await act(async () => vi.advanceTimersByTime(POLL_MS))
        expect(screen.getByText('Bread')).toBeInTheDocument()
        expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      })

      describe('changes made while the list is syncing', () => {
        const MILK = { id: 'm1', name: 'Milk', quantity: null, unit: '', checked: false, recipes: [] }
        const rows = () => screen.queryAllByRole('listitem').map((li) => li.textContent)

        /** Holds a request's answer back until `release` is called; the server has already acted on it. */
        function held() {
          let release!: () => void
          const gate = new Promise<void>((resolve) => (release = resolve))
          const answer = async (res: Response) => {
            await gate
            return res
          }
          return { answer, release: () => act(async () => release()) }
        }

        async function openList(items: (typeof MILK)[], overrides: Parameters<typeof fakeApi>[1] = {}) {
          const api = fakeApi({ items: structuredClone(items) }, overrides)
          const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
          const { default: FreshApp } = await import('./App')
          render(<FreshApp />)
          await screen.findByText('No recipes yet.')
          await user.click(tab(/List/))
          return { ...api, user }
        }
        const poll = () => act(async () => vi.advanceTimersByTime(POLL_MS))

        it('adding a listed item again updates its row, one add at a time', async () => {
          const first = held()
          let posts = 0
          const { state, user } = await openList([], {
            [`POST ${CFG.apiUrl}list/items`]: () => {
              state.items = [{ ...MILK, quantity: ++posts }] // the server adds them up
              const res = json(state.items[0], 201)
              return posts === 1 ? first.answer(res) : res
            },
          })
          await user.type(screen.getByPlaceholderText('Add an item, e.g. 2 lemons'), 'Milk{enter}Milk{enter}')
          expect(posts).toBe(1) // sent together, neither would find the other to add up with
          await first.release()
          await waitFor(() => expect(rows()).toEqual([expect.stringContaining('Milk2')]))
          expect(posts).toBe(2)
          await user.click(screen.getByRole('button', { name: 'Remove Milk' }))
          expect(rows()).toEqual([])
        })

        it('two items with the same name are ticked and removed separately', async () => {
          const { state, user } = await openList([MILK, { ...MILK, id: 'm2', unit: 'pack' }])
          await user.click(screen.getAllByRole('checkbox')[0])
          expect(screen.getByText('1 to buy · 1 in the basket')).toBeInTheDocument()
          await user.click(screen.getAllByRole('button', { name: 'Remove Milk' })[0])
          expect(rows()).toHaveLength(1)
          await user.click(screen.getByRole('button', { name: 'Remove Milk' }))
          expect(rows()).toEqual([])
          await waitFor(() => expect(state.items).toEqual([]))
        })

        it.each(['sync', 'refresh'])('an added item that a %s brings in first is listed once, and can be ticked and removed', async (how) => {
          const post = held()
          const { state, user } = await openList([MILK], {
            [`POST ${CFG.apiUrl}list/items`]: () => {
              const item = { ...MILK, id: 'm2' }
              state.items.push(item)
              return post.answer(json(item, 201))
            },
          })
          await user.type(screen.getByPlaceholderText('Add an item, e.g. 2 lemons'), 'Milk{enter}')
          if (how === 'sync') await poll()
          else await user.click(screen.getByRole('button', { name: 'Refresh' }))
          await post.release()
          await waitFor(() => expect(rows()).toHaveLength(2))

          await user.click(screen.getAllByRole('checkbox')[0])
          expect(screen.getByText('1 to buy · 1 in the basket')).toBeInTheDocument()
          await user.click(screen.getAllByRole('button', { name: 'Remove Milk' })[0])
          await user.click(screen.getAllByRole('button', { name: 'Remove Milk' })[0])
          expect(rows()).toEqual([])
        })

        it('an item being removed stays gone through a refresh, and is listed once if the removal fails', async () => {
          const del = held()
          const { user } = await openList([MILK], {
            [`DELETE ${CFG.apiUrl}list/items/:id`]: () => del.answer(json({ error: 'down' }, 500)),
          })
          await user.click(screen.getByRole('button', { name: 'Remove Milk' }))
          await user.click(screen.getByRole('button', { name: 'Refresh' }))
          expect(rows()).toEqual([])
          await del.release()
          await screen.findByRole('alert')
          expect(rows()).toHaveLength(1)
        })

        it('an answer from before a change does not undo it', async () => {
          const get = held()
          const both = [MILK, { ...MILK, id: 'm2' }]
          let hold = false
          const { state, user } = await openList(both, {
            [`GET ${CFG.apiUrl}list`]: () => (hold ? get.answer(json(both)) : json(both)),
          })
          hold = true
          await poll()
          await user.click(screen.getAllByRole('button', { name: 'Remove Milk' })[0])
          await user.click(screen.getByRole('checkbox'))
          await waitFor(() => expect(state.items).toMatchObject([{ id: 'm2', checked: true }]))
          await get.release()
          expect(rows()).toHaveLength(1)
          expect(screen.getByRole('checkbox')).toBeChecked()
        })
      })
    })
  })
})
