import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { AccessRequests } from './components/AccessRequests'
import { ErrorBoundary } from './components/ErrorBoundary'
import { HouseholdSetup } from './components/HouseholdSetup'
import { LanguagePicker } from './components/LanguagePicker'
import { PullToRefresh } from './components/PullToRefresh'
import { ListView } from './components/ListView'
import { RecipeEditor } from './components/RecipeEditor'
import { RecipesView } from './components/RecipesView'
import { SettingsView } from './components/SettingsView'
import { updateApp, watchForAppUpdates } from './lib/appUpdate'
import { completeSignIn, currentEmail, currentUser, forgetSession, hasSession, SignInNotice, signIn, signOut } from './lib/auth'
import { AuthRequiredError, CloudBackend, LocalBackend } from './lib/backend'
import { loadConfig, type AppConfig } from './lib/config'
import { isNoConnection } from './lib/connection'
import { configureReporting, flushQueue, ignoreFailure, noteError, sendReport, type Report, type ReportContext } from './lib/feedback'
import { record } from './lib/journey'
import { readStranded, saveStranded } from './lib/stranded'
import { EMPTY_VIEW, SyncStore, type Change } from './lib/sync'
import { I18nProvider, isLang, useI18n, type MessageKey } from './i18n'
import type { Backend, Recipe } from './types'

type Tab = 'recipes' | 'list' | 'settings'
type Boot =
  | { state: 'loading' }
  | { state: 'unreachable' } // no connection, and nothing from an earlier time to go by
  | { state: 'signin'; cfg: AppConfig }
  | { state: 'ready'; backend: Backend; store: SyncStore; cfg: AppConfig | null }

export const POLL_MS = 8000
export const TOAST_MS = 5000

const noSubscription = () => () => {}
const emptyView = () => EMPTY_VIEW

const byTitle = (a: Recipe, b: Recipe) => a.title.localeCompare(b.title)

export default function App() {
  return (
    <I18nProvider>
      <ErrorBoundary>
        <GrubGrab />
      </ErrorBoundary>
    </I18nProvider>
  )
}

function GrubGrab() {
  const { t, errorText, lang, setLang } = useI18n()
  const [boot, setBoot] = useState<Boot>({ state: 'loading' })
  const [tab, setTab] = useState<Tab>('recipes')
  const [editing, setEditing] = useState<Recipe | null | 'new'>(null)
  // Kept as the error / message key (not text) so they show in whatever language is picked.
  const [error, setError] = useState<unknown>(null)
  const [notice, setNotice] = useState<MessageKey | null>(null)
  const [toast, setToast] = useState<{ key: MessageKey } | null>(null)
  const [stranded, setStranded] = useState(readStranded)
  const [refreshes, setRefreshes] = useState(0) // tells panels that load their own data to reload
  // The app language saved on the signed-in account (null until /me has loaded): it follows them across
  // devices. Kept in refs so changing language doesn't re-run the data loading.
  const accountLang = useRef<string | null>(null)
  const langRef = useRef(lang)
  useEffect(() => {
    langRef.current = lang
  }, [lang])

  // ---- startup -------------------------------------------------------------
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    watchForAppUpdates()
    ;(async () => {
      let cfg: AppConfig | null
      try {
        cfg = await loadConfig()
      } catch {
        return setBoot({ state: 'unreachable' })
      }
      if (!cfg) {
        const local = new LocalBackend()
        return setBoot({ state: 'ready', backend: local, store: new SyncStore(local, null), cfg: null })
      }
      try {
        await completeSignIn(cfg)
      } catch (e) {
        if (e instanceof SignInNotice) setNotice(e.key)
        else setError(e)
      }
      // Whether the session is still good shows with the first request. Finding out here would keep the saved
      // list from someone without a signal.
      if (!hasSession()) return setBoot({ state: 'signin', cfg })
      const cloud = new CloudBackend(cfg)
      setBoot({ state: 'ready', backend: cloud, store: new SyncStore(cloud, currentUser()), cfg })
    })()
  }, [attempt])

  const backend = boot.state === 'ready' ? boot.backend : null
  const store = boot.state === 'ready' ? boot.store : null
  const cfg = boot.state === 'signin' || boot.state === 'ready' ? boot.cfg : null
  const { household, recipes, items, loaded, offline, waiting } = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.view ?? emptyView,
  )

  // ---- problem reports ------------------------------------------------------
  // Where the person is, for their journey and for every report.
  const screen =
    boot.state !== 'ready'
      ? boot.state
      : household && !household.householdId
        ? 'setup'
        : editing !== null
          ? editing === 'new'
            ? 'editor:new'
            : 'editor:edit'
          : tab
  const context = useRef<ReportContext>({ language: lang, screen })
  useEffect(() => {
    context.current = { language: lang, recipeLanguage: household?.recipeLanguage, screen }
  }, [lang, household?.recipeLanguage, screen])
  useEffect(() => record({ type: 'screen', name: screen }), [screen])

  // Once the server is reachable: report unexpected errors by themselves, and send reports kept offline.
  useEffect(() => {
    if (backend?.mode !== 'cloud') return
    configureReporting(backend, () => context.current)
    const flush = () => void flushQueue(backend)
    const onError = (e: ErrorEvent) => noteError(e.error ?? e.message, 'window')
    const onRejection = (e: PromiseRejectionEvent) => noteError(e.reason, 'promise')
    flush()
    window.addEventListener('online', flush)
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    return () => {
      configureReporting(null)
      window.removeEventListener('online', flush)
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
    }
  }, [backend])
  const sendFeedback = useCallback((report: Report) => sendReport(backend!, report, context.current), [backend])

  /** Show an error, or send the person to sign in. */
  const failed = useCallback(
    (e: unknown) => {
      // Only the cloud backend raises AuthRequiredError, and it only exists when cfg is set.
      if (e instanceof AuthRequiredError) return setBoot({ state: 'signin', cfg: cfg! })
      setError(e)
      noteError(e, context.current.screen)
    },
    [cfg],
  )
  useEffect(() => {
    store?.reportErrorsTo(failed)
  }, [store, failed])

  /** For what can't be done offline: say so. The caller still gets the error, to stay where it was. */
  const online = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      if (isNoConnection(e)) setToast({ key: 'offline.needsConnection' })
      throw e
    }
  }, [])
  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(null), TOAST_MS)
    return () => clearTimeout(id)
  }, [toast])

  /** Send what's waiting and load everything. */
  const refresh = useCallback(
    async (whenOffline: () => void = () => {}) => {
      if (!store || !backend) return
      try {
        const h = await store.loadHousehold()
        if (backend.mode === 'cloud' && accountLang.current === null) {
          if (isLang(h.language)) {
            accountLang.current = h.language
            setLang(h.language) // their account's choice wins over this device's
          } else {
            accountLang.current = langRef.current // a new account starts with whatever they're using now
            backend.saveLanguage(langRef.current).catch(() => {})
          }
        }
        setRefreshes((n) => n + 1)
        if (h.householdId) await store.load() // a new user has nothing to load until they start or join one
      } catch (e) {
        if (!isNoConnection(e) || !store.view().loaded) failed(e)
        else whenOffline()
      }
    },
    [backend, store, failed, setLang],
  )
  /** The same when the person asks for it: then say so if there's no connection. */
  const refreshNow = useCallback(async () => {
    setError(null)
    await refresh(() => setToast({ key: 'offline.needsConnection' }))
  }, [refresh])

  // Picking a language while signed in saves it to the account (best effort: it still applies here).
  useEffect(() => {
    if (backend?.mode !== 'cloud' || accountLang.current === null || accountLang.current === lang) return
    accountLang.current = lang
    backend.saveLanguage(lang).catch(() => {})
  }, [backend, lang])

  useEffect(() => {
    ;(async () => {
      await refresh()
    })()
  }, [refresh])

  // Admin panel: stable callbacks so it loads once per visit to Settings.
  const loadRequests = useCallback(() => backend!.listAccessRequests(), [backend])
  const setPendingCount = useCallback((pendingRequests: number) => store!.updateHousehold({ pendingRequests }), [store])

  /** Pull-to-refresh: switch to a newly deployed version if there is one, otherwise reload the data. */
  const pullRefresh = useCallback(async () => {
    record({ type: 'action', name: 'pull-to-refresh' })
    if (await updateApp()) return
    await refreshNow()
  }, [refreshNow])

  // Keep the list in sync with the other phone while it's open, and keep trying while there's no connection or
  // something is still to be sent.
  useEffect(() => {
    if (!store || backend?.mode !== 'cloud') return
    const sync = () => {
      if (document.visibilityState !== 'visible' || store.busy) return // the next tick catches up
      if (store.view().offline) void refresh()
      else store.poll().catch(() => {})
    }
    const wentOffline = () => store.setOffline(true)
    window.addEventListener('online', sync)
    window.addEventListener('offline', wentOffline)
    const ticking = tab === 'list' || offline || waiting > 0
    const id = ticking ? setInterval(sync, POLL_MS) : undefined
    if (ticking) document.addEventListener('visibilitychange', sync)
    return () => {
      window.removeEventListener('online', sync)
      window.removeEventListener('offline', wentOffline)
      clearInterval(id)
      document.removeEventListener('visibilitychange', sync)
    }
  }, [backend, store, tab, offline, waiting, refresh])

  /** Take over what an earlier version of the app kept apart: the list items, then the recipes. */
  const takeOverStranded = async () => {
    const { items: found, recipes: foundRecipes } = stranded!
    setStranded(null)
    for (const { name, quantity, unit } of found) void store!.change({ type: 'add', item: { name, quantity, unit } })
    let left = foundRecipes
    const keep = () => saveStranded(left.length ? { items: [], recipes: left } : null)
    keep()
    try {
      while (left.length) {
        const { id: _, ...recipe } = left[0]
        const saved = await online(() => backend!.createRecipe(recipe))
        store!.updateRecipes((all) => [...all, saved].sort(byTitle))
        left = left.slice(1)
        keep()
      }
    } catch (e) {
      setStranded(readStranded())
      if (!isNoConnection(e)) failed(e)
    }
  }

  /** Signing out ends the session on the server and forgets what's saved here, so it takes a connection. */
  const leave = async () => {
    if (!navigator.onLine) return setToast({ key: 'offline.needsConnection' })
    await store!.flush()
    const { waiting: unsent } = store!.view()
    if (unsent && !confirm(t('offline.confirmSignOut', { count: unsent }))) return
    store!.forget()
    await signOut(cfg!) // only offered in cloud mode, where cfg is set
  }

  // ---- render ---------------------------------------------------------------
  const toaster = toast && (
    <div className="toast" role="status">
      {t(toast.key)}
    </div>
  )

  if (boot.state === 'loading') return <div className="splash">{t('app.loading')}</div>

  if (boot.state === 'unreachable')
    return (
      <div className="splash">
        <img src="/icon.svg" alt="" width={96} height={96} />
        <p>{t('offline.connectOnce')}</p>
        <button className="btn" onClick={() => setAttempt((n) => n + 1)}>
          {t('offline.tryAgain')}
        </button>
      </div>
    )

  if (boot.state === 'signin')
    return (
      <div className="splash">
        <div className="splash-lang">
          <LanguagePicker />
        </div>
        <img src="/icon.svg" alt="" width={96} height={96} />
        <h1>Grub Grab</h1>
        <p className="muted">{t('app.tagline')}</p>
        {notice && <p className="notice">{t(notice)}</p>}
        {error !== null && <p className="error">{errorText(error)}</p>}
        <button className="btn google" onClick={() => (navigator.onLine ? signIn(boot.cfg) : setToast({ key: 'offline.needsConnection' }))}>
          {t('signin.google')}
        </button>
        <p className="legal">
          <a href="/privacy.html" target="_blank" rel="noopener">
            {t('app.privacy')}
          </a>
        </p>
        {toaster}
      </div>
    )

  const { backend: b, store: data } = boot

  // Wait for /me before showing anything, so a new user never sees an empty app flash before the welcome screen.
  // (If /me fails, fall through to the app, which shows the error banner.)
  if (household === null && error === null) return <div className="splash">{t('app.loading')}</div>

  if (household && !household.householdId)
    return (
      <div className="app">
        <main>
          <HouseholdSetup
            email={currentEmail()}
            onSignOut={() => void leave()}
            onStart={async () => {
              data.setHousehold(await online(() => b.createHousehold(lang))) // its recipe language starts as theirs
              await refreshNow()
            }}
            onJoin={async (code) => {
              data.setHousehold(await online(() => b.joinHousehold(code)))
              await refreshNow()
            }}
          />
        </main>
        {toaster}
      </div>
    )

  if (editing !== null) {
    const recipe = editing === 'new' ? null : editing
    return (
      <>
        <RecipeEditor
          recipe={recipe}
          knownTags={[...new Set(recipes.flatMap((r) => r.tags ?? []))].sort()}
          onImport={cfg?.aiImport && b.mode === 'cloud' ? (link) => online(() => b.importRecipe(link)) : undefined}
          onFeedback={b.mode === 'cloud' ? sendFeedback : undefined}
          onImportOutcome={(jobId, outcome, changes) =>
            void sendFeedback({ kind: 'outcome', jobId, outcome, changes }).catch(ignoreFailure)
          }
          recipeLanguage={isLang(household?.recipeLanguage) ? household.recipeLanguage : undefined}
          onCancel={() => setEditing(null)}
          onSave={async (input) => {
            const saved = await online(() => (recipe ? b.updateRecipe(recipe.id, input) : b.createRecipe(input)))
            data.updateRecipes((prev) => [...prev.filter((r) => r.id !== saved.id), saved].sort(byTitle))
            setEditing(null)
          }}
          onDelete={
            recipe
              ? async () => {
                  await online(() => b.deleteRecipe(recipe.id)) // errors are shown by the editor
                  data.updateRecipes((prev) => prev.filter((r) => r.id !== recipe.id))
                  setEditing(null)
                }
              : undefined
          }
        />
        {toaster}
      </>
    )
  }

  /** Change the list: shown at once, and sent when there's a connection. If it's refused, the banner says why. */
  const change = (what: Change) => {
    setError(null)
    void data.change(what)
  }

  const toBuy = items.filter((i) => !i.checked).length
  // Placeholders until the first load arrives. If it failed, the error banner explains instead.
  const loading = !loaded && !error

  return (
    <div className="app">
      <PullToRefresh onRefresh={pullRefresh} />
      {offline && (
        <p className="offline-bar" role="status">
          {waiting ? t('offline.waiting', { count: waiting }) : t('offline.saved')}
        </p>
      )}
      {error !== null && (
        <button className="banner" role="alert" onClick={() => setError(null)}>
          {errorText(error)}
        </button>
      )}
      <main>
        {stranded && b.mode === 'cloud' && loaded && !offline && (
          <section className="panel">
            <p>{t('offline.found', { names: [...stranded.items.map((i) => i.name), ...stranded.recipes.map((r) => r.title)].join(', ') })}</p>
            <div className="found-actions">
              <button className="btn" onClick={() => void takeOverStranded()}>
                {t('offline.takeOver')}
              </button>
              <button
                className="btn secondary"
                onClick={() => {
                  saveStranded(null)
                  setStranded(null)
                }}
              >
                {t('offline.discard')}
              </button>
            </div>
          </section>
        )}
        {tab === 'recipes' && (
          <RecipesView
            recipes={recipes}
            loading={loading}
            hasList={items.length > 0}
            onOpen={(r) => setEditing(r ?? 'new')}
            onMakeList={async (recipeIds, mode) => {
              setError(null)
              const outcome = await data.change({ type: 'generate', recipeIds, mode, seen: items.map((i) => i.id) })
              // A new list opens. Stay here after adding to one, or if refused (the banner says why).
              if (mode === 'replace' && outcome !== 'refused') setTab('list')
            }}
            toCook={household?.toCook}
            onCooked={(recipe) => change({ type: 'cooked', recipeId: recipe.id })}
          />
        )}
        {tab === 'list' && (
          <ListView
            items={items}
            loading={loading}
            onRefresh={() => void refreshNow()}
            remembered={household?.aisles}
            onMove={(item, aisle) => change({ type: 'aisle', name: item.name, aisle })}
            onToggle={(item) => change({ type: 'check', id: item.id, checked: !item.checked })}
            onAdd={(item) => change({ type: 'add', item })}
            onDelete={(item) => change({ type: 'remove', ids: [item.id] })}
            onClear={(onlyChecked) =>
              change({ type: 'remove', ids: items.filter((i) => i.checked || !onlyChecked).map((i) => i.id) })
            }
          />
        )}
        {tab === 'settings' && (
          <SettingsView
            mode={b.mode}
            onFeedback={b.mode === 'cloud' ? sendFeedback : undefined}
            household={household}
            email={currentEmail()}
            onSignOut={() => void leave()}
            onDeleteAccount={
              b.mode === 'cloud'
                ? async () => {
                    await online(b.deleteAccount)
                    forgetSession()
                    data.forget()
                    setNotice('signin.accountDeleted')
                    setBoot({ state: 'signin', cfg: cfg! })
                  }
                : undefined
            }
            adminPanel={
              household?.admin && (
                <AccessRequests
                  load={loadRequests}
                  decide={(username, approve) => online(() => b.decideAccess(username, approve))}
                  declineAll={() => online(b.declineAllPending)}
                  onCount={setPendingCount}
                  reloadKey={refreshes}
                />
              )
            }
            onRotate={async () => data.updateHousehold(await online(b.rotateInvite))}
            onRecipeLanguage={
              b.mode === 'cloud'
                ? async (language) => {
                    setError(null)
                    try {
                      data.updateHousehold(await online(() => b.setRecipeLanguage(language)))
                    } catch (e) {
                      if (!isNoConnection(e)) failed(e) // that has been said already
                    }
                  }
                : undefined
            }
            onJoin={async (code) => {
              data.setHousehold(await online(() => b.joinHousehold(code)))
              await refreshNow()
            }}
          />
        )}
      </main>

      <nav className="tabs">
        <button className={tab === 'recipes' ? 'active' : ''} onClick={() => setTab('recipes')}>
          <span aria-hidden>📖</span>
          {t('tab.recipes')}
        </button>
        <button className={tab === 'list' ? 'active' : ''} onClick={() => setTab('list')}>
          <span aria-hidden>🛒</span>
          {t('tab.list')}
          {toBuy ? ` (${toBuy})` : ''}
        </button>
        <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>
          <span aria-hidden>⚙️</span>
          {t('tab.settings')}
          {household?.pendingRequests ? ` (${household.pendingRequests})` : ''}
        </button>
      </nav>
      {toaster}
    </div>
  )
}
