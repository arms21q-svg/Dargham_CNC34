'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { closeDisplayNumbers } from '../utils/categories'
import type { SiteData, Manager, Product, PortfolioCategory } from '../types/siteData'
import type { HomeSettings, ContactSettings } from '../types/siteData'
import {
  createDefaultSiteData,
  DEFAULT_ADMIN_EMAIL,
} from '../data/defaultSiteData'
import {
  ADMIN_AUTH_KEY,
  getAuthToken,
  getAdminRole,
  isSuperAdminSession,
  isVercelHost,
  loadSiteData,
  loadSiteDataFresh,
  loginWithApi,
  mergePublishWithServerCatalog,
  slimPublishMedia,
  publishSiteData,
  purgeStaleClientCache,
  saveSiteDataLocal,
  setAdminRole,
  setAdminSessionCookie,
  setAuthToken,
} from '../utils/siteDataStorage'
import { readBootstrapSiteData, shouldApplyIncomingSiteData, resolveInitialSiteData } from '../utils/siteBootstrap'

interface SiteDataContextType {
  siteData: SiteData
  loading: boolean
  /** False until client restores admin session from storage (avoids login↔admin redirect loops). */
  authReady: boolean
  isAdmin: boolean
  adminRole: string | null
  isSuperAdmin: boolean
  login: (email: string, password: string) => Promise<{ ok: boolean; error?: string }>
  logout: () => void
  updateHome: (home: Partial<HomeSettings>) => void
  updateContact: (contact: Partial<ContactSettings>) => void
  updateProducts: (products: Product[]) => void
  addProduct: (product: Product) => void
  addProducts: (products: Product[]) => void
  updateProduct: (product: Product) => void
  deleteProduct: (id: string) => void
  updateCategories: (categories: PortfolioCategory[]) => void
  addCategory: (category: PortfolioCategory) => void
  updateCategory: (category: PortfolioCategory) => void
  deleteCategory: (id: string) => void
  updateManagers: (managers: Manager[]) => void
  addManager: (manager: Manager) => void
  updateManager: (manager: Manager) => void
  deleteManager: (id: string) => void
  updateAdminPassword: (password: string) => void
  updateAdminEmail: (email: string) => void
  saveDraft: () => void
  publish: (override?: SiteData) => Promise<{ ok: boolean; message: string }>
}

const SiteDataContext = createContext<SiteDataContextType | null>(null)

function patchData(prev: SiteData, patch: Partial<SiteData>): SiteData {
  return {
    ...prev,
    ...patch,
    updatedAt: Date.now(),
    home: { ...prev.home, ...patch.home },
    about: {
      ...prev.about,
      ...patch.about,
      stats: patch.about?.stats ?? prev.about.stats,
    },
    contact: { ...prev.contact, ...patch.contact },
    settings: { ...prev.settings, ...patch.settings },
    products: patch.products ?? prev.products,
    categories: patch.categories ?? prev.categories,
    managers: patch.managers ?? prev.managers,
  }
}

function productMediaChanged(prev: Product | undefined, next: Product) {
  if (!prev) return true
  if ((prev.image ?? '') !== (next.image ?? '')) return true
  const previousImages = prev.images ?? []
  const nextImages = next.images ?? []
  if (previousImages.length !== nextImages.length) return true
  if (previousImages.some((url, index) => url !== nextImages[index])) return true
  return (
    (prev.attachment?.data ?? '') !== (next.attachment?.data ?? '') ||
    (prev.attachment?.name ?? '') !== (next.attachment?.name ?? '')
  )
}

export function SiteDataProvider({
  children,
  initialSiteData = null,
}: {
  children: ReactNode
  initialSiteData?: SiteData | null
}) {
  const [siteData, setSiteData] = useState<SiteData>(() => {
    const boot = resolveInitialSiteData(initialSiteData)
    return boot ?? createDefaultSiteData()
  })
  const [loading, setLoading] = useState(() => !resolveInitialSiteData(initialSiteData))
  const [authReady, setAuthReady] = useState(false)
  const [isAdmin, setIsAdmin] = useState(false)
  const [adminRole, setAdminRoleState] = useState<string | null>(null)
  const skipLocalSaveRef = useRef(false)
  const dirtyMediaRef = useRef(new Set<string>())
  const removedProductIdsRef = useRef(new Set<string>())
  const removedCategoryIdsRef = useRef(new Set<string>())
  const catalogEpochRef = useRef(0)

  const withoutRemoved = useCallback((data: SiteData): SiteData => {
    const productIds = removedProductIdsRef.current
    const categoryIds = removedCategoryIdsRef.current
    if (productIds.size === 0 && categoryIds.size === 0) return data
    return {
      ...data,
      products: data.products.filter((product) => !productIds.has(product.id)),
      categories: (data.categories ?? []).filter((category) => !categoryIds.has(category.id)),
    }
  }, [])

  // Hydrate auth before children's useEffect redirects (layout effects run parent→… wait: child-first).
  // Parent useLayoutEffect still runs before child's useEffect, which stops the login↔admin loop.
  useLayoutEffect(() => {
    purgeStaleClientCache()

    const boot = readBootstrapSiteData()
    if (boot) {
      setSiteData((prev) => (shouldApplyIncomingSiteData(boot, prev) ? boot : prev))
      setLoading(false)
    }

    // JWT in sessionStorage is the source of truth for admin UI on production.
    const token = getAuthToken()
    const flagged = sessionStorage.getItem(ADMIN_AUTH_KEY) === 'true'

    if (token) {
      sessionStorage.setItem(ADMIN_AUTH_KEY, 'true')
      setAdminSessionCookie(true)
      setIsAdmin(true)
      setAdminRoleState(getAdminRole())
    } else if (flagged && isVercelHost()) {
      sessionStorage.removeItem(ADMIN_AUTH_KEY)
      setAdminSessionCookie(false)
      setIsAdmin(false)
      setAdminRole(null)
      setAdminRoleState(null)
    } else if (flagged) {
      setIsAdmin(true)
      setAdminSessionCookie(true)
      setAdminRoleState(getAdminRole())
    } else {
      setIsAdmin(false)
      setAdminRoleState(null)
    }
    setAuthReady(true)
  }, [])

  useEffect(() => {
    let cancelled = false

    const token = getAuthToken()
    const boot = resolveInitialSiteData(initialSiteData)

    const epoch = catalogEpochRef.current
    const applyFresh = (data: SiteData | null) => {
      if (!data || cancelled || epoch !== catalogEpochRef.current) return
      const next = withoutRemoved(data)
      setSiteData((prev) => (shouldApplyIncomingSiteData(next, prev) ? next : prev))
      saveSiteDataLocal(next)
    }

    if (boot) {
      applyFresh(boot)
      setLoading(false)
    }

    const refreshFromApi = () => {
      loadSiteDataFresh()
        .then(applyFresh)
        .catch(() => {
          /* keep bootstrap */
        })
    }

    // Public: show SSR bootstrap immediately, then refresh catalog from DB.
    if (boot && !token) {
      const idle =
        typeof window.requestIdleCallback === 'function'
          ? window.requestIdleCallback(refreshFromApi, { timeout: 1200 })
          : null
      const timer = window.setTimeout(refreshFromApi, idle == null ? 800 : 3000)
      const onFocus = () => refreshFromApi()
      window.addEventListener('focus', onFocus)
      return () => {
        cancelled = true
        if (idle != null && typeof window.cancelIdleCallback === 'function') {
          window.cancelIdleCallback(idle)
        }
        window.clearTimeout(timer)
        window.removeEventListener('focus', onFocus)
      }
    }

    if (!boot) {
      loadSiteData()
        .then((data) => {
          if (data) applyFresh(data)
        })
        .catch(() => {
          /* keep local/defaults */
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }

    return () => {
      cancelled = true
    }
  }, [initialSiteData, withoutRemoved])

  useEffect(() => {
    const onPublished = () => {
      const epoch = catalogEpochRef.current
      void loadSiteDataFresh()
        .then((data) => {
          if (!data || epoch !== catalogEpochRef.current) return
          const next = withoutRemoved(data)
          setSiteData((prev) => (shouldApplyIncomingSiteData(next, prev) ? next : prev))
          saveSiteDataLocal(next)
        })
        .catch(() => {
          /* keep current */
        })
    }
    window.addEventListener('dorgham-catalog-published', onPublished)
    return () => window.removeEventListener('dorgham-catalog-published', onPublished)
  }, [withoutRemoved])

  useEffect(() => {
    if (!authReady || !isAdmin) return

    let cancelled = false
    const epoch = catalogEpochRef.current
    loadSiteData()
      .then((data) => {
        if (!data || cancelled || epoch !== catalogEpochRef.current) return
        const next = withoutRemoved(data)
        setSiteData(next)
        saveSiteDataLocal(next)
      })
      .catch(() => {
        /* keep current */
      })

    return () => {
      cancelled = true
    }
  }, [authReady, isAdmin, withoutRemoved])

  useEffect(() => {
    if (loading) return
    const timer = window.setTimeout(() => {
      if (skipLocalSaveRef.current) return
      saveSiteDataLocal(siteData)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [siteData, loading])

  const login = useCallback(async (email: string, password: string) => {
    const apiResult = await loginWithApi(email, password)
    if (apiResult.ok) {
      sessionStorage.setItem(ADMIN_AUTH_KEY, 'true')
      setAdminSessionCookie(true)
      setIsAdmin(true)
      setAdminRoleState(apiResult.role ?? getAdminRole())
      void loadSiteData()
        .then((fresh) => {
          if (!fresh) return
          setSiteData(fresh)
          saveSiteDataLocal(fresh)
        })
        .catch(() => {
          /* token session is valid; site data reload can finish in background */
        })
      return { ok: true }
    }

    // Offline login only in local development without Vercel/API
    if (process.env.NODE_ENV !== 'development' || isVercelHost()) {
      return {
        ok: false,
        error:
          apiResult.error ??
          'تعذر تسجيل الدخول عبر السيرفر. تحقق من الإنترنت وحاول مجدداً',
      }
    }

    const expectedEmail = (siteData.settings.adminEmail || DEFAULT_ADMIN_EMAIL)
      .trim()
      .toLowerCase()
    const expectedPassword = siteData.settings.adminPassword?.trim()
    const inputEmail = email.trim().toLowerCase()

    if (expectedPassword && inputEmail === expectedEmail && password === expectedPassword) {
      sessionStorage.setItem(ADMIN_AUTH_KEY, 'true')
      setAdminSessionCookie(true)
      setAdminRole('super')
      setAdminRoleState('super')
      setIsAdmin(true)
      return { ok: true }
    }

    if (apiResult.useFallback) {
      return { ok: false, error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة' }
    }

    return { ok: false, error: apiResult.error ?? 'البريد الإلكتروني أو كلمة المرور غير صحيحة' }
  }, [siteData.settings.adminEmail, siteData.settings.adminPassword])

  const logout = useCallback(() => {
    skipLocalSaveRef.current = true
    sessionStorage.removeItem(ADMIN_AUTH_KEY)
    setAuthToken(null)
    setAdminRole(null)
    setAdminSessionCookie(false)
    setIsAdmin(false)
    setAdminRoleState(null)

    void loadSiteData()
      .then((data) => {
        if (!data) return
        setSiteData(data)
        saveSiteDataLocal(data)
      })
      .finally(() => {
        skipLocalSaveRef.current = false
      })
  }, [])

  const updateHome = useCallback((home: Partial<HomeSettings>) => {
    setSiteData((prev) => {
      const nextSlides = home.slideImages
      const prevSlides = prev.home?.slideImages ?? []
      if (
        nextSlides &&
        (nextSlides.length !== prevSlides.length ||
          nextSlides.some((url, index) => url !== prevSlides[index]))
      ) {
        dirtyMediaRef.current.add('home')
      }
      return patchData(prev, { home: { ...prev.home, ...home } })
    })
  }, [])

  const updateContact = useCallback((contact: Partial<ContactSettings>) => {
    setSiteData((prev) => patchData(prev, { contact: { ...prev.contact, ...contact } }))
  }, [])

  const updateProducts = useCallback((products: Product[]) => {
    setSiteData((prev) => patchData(prev, { products }))
  }, [])

  const addProduct = useCallback((product: Product) => {
    dirtyMediaRef.current.add(product.id)
    setSiteData((prev) => {
      if (prev.products.some((p) => p.id === product.id)) {
        return patchData(prev, {
          products: prev.products.map((p) => (p.id === product.id ? product : p)),
        })
      }
      return patchData(prev, { products: [...prev.products, product] })
    })
  }, [])

  const addProducts = useCallback((items: Product[]) => {
    if (items.length === 0) return
    for (const item of items) dirtyMediaRef.current.add(item.id)
    setSiteData((prev) => {
      const byId = new Map(prev.products.map((p) => [p.id, p]))
      for (const item of items) {
        byId.set(item.id, item)
      }
      return patchData(prev, { products: [...byId.values()] })
    })
  }, [])

  const updateProduct = useCallback((product: Product) => {
    setSiteData((prev) => {
      const current = prev.products.find((item) => item.id === product.id)
      if (productMediaChanged(current, product)) dirtyMediaRef.current.add(product.id)
      return patchData(prev, {
        products: prev.products.map((p) => (p.id === product.id ? product : p)),
      })
    })
  }, [])

  const deleteProduct = useCallback((id: string) => {
    catalogEpochRef.current += 1
    removedProductIdsRef.current.add(id)
    setSiteData((prev) => {
      const removed = prev.products.find((product) => product.id === id)
      return patchData(prev, {
        products: closeDisplayNumbers(
          prev.products.filter((product) => product.id !== id),
          removed ? [removed.categoryId] : []
        ),
      })
    })
  }, [])

  const updateCategories = useCallback((categories: PortfolioCategory[]) => {
    setSiteData((prev) => patchData(prev, { categories }))
  }, [])

  const addCategory = useCallback((category: PortfolioCategory) => {
    dirtyMediaRef.current.add(`category:${category.id}`)
    setSiteData((prev) => patchData(prev, { categories: [...prev.categories, category] }))
  }, [])

  const updateCategory = useCallback((category: PortfolioCategory) => {
    dirtyMediaRef.current.add(`category:${category.id}`)
    setSiteData((prev) => {
      const current = prev.categories.find((item) => item.id === category.id)
      if ((current?.image ?? '') !== (category.image ?? '')) {
        dirtyMediaRef.current.add(`category:${category.id}`)
      }
      return patchData(prev, {
        categories: prev.categories.map((c) => (c.id === category.id ? category : c)),
      })
    })
  }, [])

  const deleteCategory = useCallback((id: string) => {
    catalogEpochRef.current += 1
    removedCategoryIdsRef.current.add(id)
    setSiteData((prev) => {
      for (const product of prev.products) {
        if (product.categoryId === id) removedProductIdsRef.current.add(product.id)
      }
      return patchData(prev, {
        categories: prev.categories.filter((c) => c.id !== id),
        products: prev.products.filter((p) => p.categoryId !== id),
      })
    })
  }, [])

  const updateManagers = useCallback((managers: Manager[]) => {
    setSiteData((prev) => patchData(prev, { managers }))
  }, [])

  const addManager = useCallback((manager: Manager) => {
    setSiteData((prev) => patchData(prev, { managers: [...prev.managers, manager] }))
  }, [])

  const updateManager = useCallback((manager: Manager) => {
    setSiteData((prev) =>
      patchData(prev, {
        managers: prev.managers.map((m) => (m.id === manager.id ? manager : m)),
      })
    )
  }, [])

  const deleteManager = useCallback((id: string) => {
    setSiteData((prev) =>
      patchData(prev, { managers: prev.managers.filter((m) => m.id !== id) })
    )
  }, [])

  const updateAdminPassword = useCallback((password: string) => {
    setSiteData((prev) => ({
      ...prev,
      settings: { ...prev.settings, adminPassword: password },
    }))
  }, [])

  const updateAdminEmail = useCallback((email: string) => {
    setSiteData((prev) => ({
      ...prev,
      settings: { ...prev.settings, adminEmail: email.trim().toLowerCase() },
    }))
  }, [])

  const saveDraft = useCallback(() => {
    saveSiteDataLocal(siteData)
  }, [siteData])

  const publish = useCallback(async (override?: SiteData) => {
    const omitted = {
      productIds: removedProductIdsRef.current,
      categoryIds: removedCategoryIdsRef.current,
    }
    let payload = withoutRemoved(override ?? siteData)
    if (getAuthToken()) {
      const fresh = await loadSiteDataFresh()
      if (!fresh) {
        return { ok: false, message: 'تعذر قراءة قاعدة البيانات، ولم يُنشر شيء حتى لا تعود البيانات المحذوفة' }
      }
      const freshProductIds = new Set(fresh.products.map((product) => product.id))
      const freshCategoryIds = new Set((fresh.categories ?? []).map((category) => category.id))
      payload = withoutRemoved(
        slimPublishMedia(
          mergePublishWithServerCatalog(payload, fresh, omitted),
          fresh,
          dirtyMediaRef.current
        )
      )
      payload = {
        ...payload,
        products: payload.products.filter(
          (product) => freshProductIds.has(product.id) || dirtyMediaRef.current.has(product.id)
        ),
        categories: (payload.categories ?? []).filter(
          (category) => freshCategoryIds.has(category.id) || dirtyMediaRef.current.has(`category:${category.id}`)
        ),
        home: dirtyMediaRef.current.has('home') ? payload.home : fresh.home,
      }
    }
    const result = await publishSiteData(payload)
    if (result.ok) {
      const publishedProductIds = new Set(payload.products.map((product) => product.id))
      const publishedCategoryIds = new Set((payload.categories ?? []).map((category) => category.id))
      for (const id of removedProductIdsRef.current) {
        if (!publishedProductIds.has(id)) removedProductIdsRef.current.delete(id)
      }
      for (const id of removedCategoryIdsRef.current) {
        if (!publishedCategoryIds.has(id)) removedCategoryIdsRef.current.delete(id)
      }
      const confirmed = await loadSiteDataFresh()
      if (confirmed) {
        const fresh = withoutRemoved(confirmed)
        setSiteData(fresh)
        saveSiteDataLocal(fresh)
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('dorgham-catalog-published'))
      }
    }
    return result
  }, [siteData, withoutRemoved])

  return (
    <SiteDataContext.Provider
      value={{
        siteData,
        loading,
        authReady,
        isAdmin,
        adminRole,
        isSuperAdmin: adminRole === 'super' || isSuperAdminSession(),
        login,
        logout,
        updateHome,
        updateContact,
        updateProducts,
        addProduct,
        addProducts,
        updateProduct,
        deleteProduct,
        updateCategories,
        addCategory,
        updateCategory,
        deleteCategory,
        updateManagers,
        addManager,
        updateManager,
        deleteManager,
        updateAdminPassword,
        updateAdminEmail,
        saveDraft,
        publish,
      }}
    >
      {children}
    </SiteDataContext.Provider>
  )
}

export function useSiteData() {
  const ctx = useContext(SiteDataContext)
  if (!ctx) throw new Error('useSiteData must be used within SiteDataProvider')
  return ctx
}
