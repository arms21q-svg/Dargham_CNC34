import type { SiteData, Product } from '../types/siteData'
import {
  createDefaultSiteData,
  DEFAULT_ADMIN_EMAIL,
} from '../data/defaultSiteData'
import { stripHeavyEmbeddedMedia } from './lightSiteData'
import { apiUrl } from './apiBase'

export const SITE_DATA_KEY = 'dorgham-cnc-site-data'
export const SITE_DATA_VERSION_KEY = 'dorgham-cnc-data-version'
export const ADMIN_AUTH_KEY = 'dorgham-cnc-admin-auth'
export const AUTH_TOKEN_KEY = 'dorgham-cnc-auth-token'
export const ADMIN_ROLE_KEY = 'dorgham-cnc-admin-role'

/** Static hosting (cPanel only) — Vercel does not run PHP. */
const STATIC_SAVE_ENDPOINT = apiUrl('/api/save-data.php')
/** Publish can take longer with many products; keep under Vercel maxDuration. */
const FETCH_TIMEOUT_MS = 55_000
const LOGIN_TIMEOUT_MS = 20_000
export const MAX_PUBLISH_CHARS = 3_400_000

export function countEmbeddedImages(data: SiteData): number {
  let count = 0
  const check = (value?: string) => {
    if (value?.startsWith('data:')) count += 1
  }
  for (const url of data.home?.slideImages ?? []) check(url)
  check(data.about?.image)
  for (const product of data.products ?? []) {
    check(product.image)
    for (const url of product.images ?? []) check(url)
  }
  return count
}

export function estimateSiteDataSize(data: SiteData): number {
  try {
    return JSON.stringify(data).length
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

export function isVercelHost(): boolean {
  if (typeof window === 'undefined') return false
  const h = window.location.hostname
  return h.includes('vercel.app') || h.includes('dhirghamcnc.com')
}

/** After deploy: drop stale site cache + unregister legacy service workers. */
export function purgeStaleClientCache() {
  if (typeof window === 'undefined') return

  const buildId = process.env.NEXT_PUBLIC_BUILD_ID ?? ''
  if (buildId) {
    const stored = localStorage.getItem(SITE_DATA_VERSION_KEY)
    if (stored !== buildId) {
      localStorage.removeItem(SITE_DATA_KEY)
      localStorage.setItem(SITE_DATA_VERSION_KEY, buildId)
    }
  }

  if ('serviceWorker' in navigator) {
    void navigator.serviceWorker.getRegistrations().then((regs) => {
      for (const reg of regs) void reg.unregister()
    })
  }

  if ('caches' in window) {
    void caches.keys().then((keys) => {
      for (const key of keys) {
        if (/dorgham|site-data|workbox|precache/i.test(key)) void caches.delete(key)
      }
    })
  }
}

/** Admin UI session without API JWT cannot publish on Vercel. */
export function hasPublishSession(): boolean {
  return Boolean(getAuthToken())
}

export function getAuthToken(): string | null {
  if (typeof window === 'undefined') return null
  return sessionStorage.getItem(AUTH_TOKEN_KEY)
}

export const ADMIN_SESSION_COOKIE = 'dorgham_admin_session'

export function setAdminSessionCookie(active: boolean) {
  if (typeof document === 'undefined') return
  const secure =
    typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : ''
  if (active) {
    document.cookie = `${ADMIN_SESSION_COOKIE}=1; Path=/; Max-Age=${7 * 24 * 3600}; SameSite=Lax${secure}`
  } else {
    document.cookie = `${ADMIN_SESSION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secure}`
  }
}

export function setAuthToken(token: string | null): boolean {
  if (typeof window === 'undefined') return false
  try {
    if (token) {
      sessionStorage.setItem(AUTH_TOKEN_KEY, token)
      setAdminSessionCookie(true)
    } else {
      sessionStorage.removeItem(AUTH_TOKEN_KEY)
      sessionStorage.removeItem(ADMIN_ROLE_KEY)
      setAdminSessionCookie(false)
    }
    return true
  } catch {
    return false
  }
}

export function setAdminRole(role: string | null) {
  if (typeof window === 'undefined') return
  if (role) sessionStorage.setItem(ADMIN_ROLE_KEY, role)
  else sessionStorage.removeItem(ADMIN_ROLE_KEY)
}

export function getAdminRole(): string | null {
  if (typeof window === 'undefined') return null
  const stored = sessionStorage.getItem(ADMIN_ROLE_KEY)
  if (stored) return stored

  const token = getAuthToken()
  if (!token) return null
  try {
    const payload = JSON.parse(atob(token.split('.')[1] ?? '')) as { role?: string }
    if (payload.role) {
      sessionStorage.setItem(ADMIN_ROLE_KEY, payload.role)
      return payload.role
    }
  } catch {
    /* ignore */
  }
  return null
}

export function getAdminEmailFromToken(): string | null {
  if (typeof window === 'undefined') return null
  const token = getAuthToken()
  if (!token) return null
  try {
    const payload = JSON.parse(atob(token.split('.')[1] ?? '')) as { email?: string }
    const email = payload.email?.trim().toLowerCase()
    return email || null
  } catch {
    return null
  }
}

export function isSuperAdminSession(): boolean {
  return getAdminRole() === 'super'
}

export function mergeSiteData(base: SiteData, patch: Partial<SiteData>): SiteData {
  return {
    ...base,
    ...patch,
    home: { ...base.home, ...patch.home },
    about: { ...base.about, ...patch.about, stats: patch.about?.stats ?? base.about.stats },
    contact: { ...base.contact, ...patch.contact },
    settings: { ...base.settings, ...patch.settings },
    products: patch.products ?? base.products,
    categories: patch.categories ?? base.categories,
    managers: patch.managers ?? base.managers,
  }
}

/** Admin publish needs embedded base64; public clients use /api/.../image proxy URLs. */
function normalizeClientSiteData(result: SiteData, defaults: SiteData): SiteData {
  const merged = preserveAdminCredentials(result, [defaults, result])
  if (getAuthToken()) return merged
  return stripHeavyEmbeddedMedia(merged)
}

function isProxyProductImage(url: string | undefined): boolean {
  return Boolean(url?.startsWith('/api/products/'))
}

function isProxySlideImage(url: string | undefined): boolean {
  return Boolean(url?.startsWith('/api/site/slides/'))
}

function isProxyAttachment(url: string | undefined): boolean {
  return Boolean(url?.includes('/attachment'))
}

function mergeAttachment(local: Product, db: Product): Product['attachment'] {
  const localAtt = local.attachment
  if (!localAtt?.name?.trim()) return undefined

  const localData = localAtt.data?.trim() ?? ''
  const dbData = db.attachment?.data?.trim() ?? ''

  if ((!localData || isProxyAttachment(localData)) && dbData && !isProxyAttachment(dbData)) {
    return { ...localAtt, data: dbData }
  }

  return localAtt
}

/** Restore DB media when the admin UI still holds public proxy URLs from bootstrap. */
export function mergePublishPayload(local: SiteData, stored: SiteData): SiteData {
  const storedById = new Map(stored.products.map((p) => [p.id, p]))
  const localById = new Map<string, (typeof local.products)[number]>()
  for (const p of local.products ?? []) {
    localById.set(p.id, p)
  }
  const products = [...localById.values()].map((p) => {
    const db = storedById.get(p.id)
    if (!db) return p

    let image = p.image
    let images = p.images ?? []

    const localImageMissing = !p.image?.trim() || isProxyProductImage(p.image)
    if (localImageMissing && db.image?.trim() && !isProxyProductImage(db.image)) {
      image = db.image
    }

    const galleryProxy =
      images.length === 0 || images.every((u) => !u || isProxyProductImage(u))
    if (galleryProxy && db.images?.some((u) => u && !isProxyProductImage(u))) {
      images = db.images
    } else {
      images = images.map((u, i) => {
        const storedUrl = db.images?.[i]
        if (isProxyProductImage(u) && storedUrl && !isProxyProductImage(storedUrl)) {
          return storedUrl
        }
        return u
      })
    }

    return { ...p, image, images, attachment: mergeAttachment(p, db) }
  })

  const slideImages = (local.home?.slideImages ?? []).map((url, index) => {
    const storedUrl = stored.home?.slideImages?.[index]
    const localSlideMissing = !url?.trim() || isProxySlideImage(url)
    if (localSlideMissing && storedUrl?.trim() && !isProxySlideImage(storedUrl)) {
      return storedUrl
    }
    return url
  })

  return {
    ...local,
    products,
    home: { ...local.home, slideImages },
  }
}

/**
 * Keep server-only catalog rows when the admin client has a partial product list
 * (e.g. stale localStorage) so publish does not delete existing works.
 */
export function mergePublishWithServerCatalog(
  local: SiteData,
  stored: SiteData,
  omitted?: { productIds?: ReadonlySet<string>; categoryIds?: ReadonlySet<string> }
): SiteData {
  const localProductIds = new Set((local.products ?? []).map((p) => p.id))
  const localCategoryIds = new Set((local.categories ?? []).map((c) => c.id))

  const extraProducts = (stored.products ?? []).filter(
    (p) => !localProductIds.has(p.id) && !omitted?.productIds?.has(p.id)
  )
  const extraCategories = (stored.categories ?? []).filter(
    (c) => !localCategoryIds.has(c.id) && !omitted?.categoryIds?.has(c.id)
  )

  if (extraProducts.length === 0 && extraCategories.length === 0) return local

  return {
    ...local,
    products: [...(local.products ?? []), ...extraProducts],
    categories: [...(local.categories ?? []), ...extraCategories],
  }
}

/**
 * Keep new/changed files, and replace images already stored in the database
 * with short proxy URLs. The server keeps the stored bytes.
 */
export function slimPublishMedia(
  local: SiteData,
  stored: SiteData,
  dirtyIds: ReadonlySet<string>
): SiteData {
  const storedIds = new Set((stored.products ?? []).map((product) => product.id))
  const storedCategoryIds = new Set((stored.categories ?? []).map((category) => category.id))

  return {
    ...local,
    products: (local.products ?? []).map((product) => {
      if (!storedIds.has(product.id) || dirtyIds.has(product.id)) return product
      return {
        ...product,
        image: product.image?.startsWith('data:') ? proxyProductImage(product.id) : product.image,
        images: (product.images ?? []).map((url, index) =>
          url?.startsWith('data:') ? proxyProductImage(product.id, index) : url
        ),
        attachment:
          product.attachment?.data?.startsWith('data:')
            ? {
                ...product.attachment,
                data: `/api/products/${encodeURIComponent(product.id)}/attachment`,
              }
            : product.attachment,
      }
    }),
    categories: (local.categories ?? []).map((category) => {
      if (!storedCategoryIds.has(category.id) || dirtyIds.has(`category:${category.id}`)) {
        return category
      }
      if (!category.image?.startsWith('data:')) return category
      return {
        ...category,
        image: `/api/categories/${encodeURIComponent(category.id)}/image`,
      }
    }),
    home: dirtyIds.has('home')
      ? local.home
      : {
          ...local.home,
          slideImages: (local.home?.slideImages ?? []).map((url, index) =>
            url?.startsWith('data:') ? `/api/site/slides/${index}/image` : url
          ),
        },
  }
}

function preserveAdminCredentials(result: SiteData, candidates: SiteData[]): SiteData {
  const emailFromResult = result.settings.adminEmail?.trim()
  const emailFromToken = getAdminEmailFromToken()
  const emailSource = candidates.find((c) => c.settings.adminEmail?.trim())
  const adminEmail =
    emailFromResult ||
    emailFromToken ||
    emailSource?.settings.adminEmail?.trim() ||
    (getAuthToken() ? '' : DEFAULT_ADMIN_EMAIL)

  return {
    ...result,
    settings: {
      ...result.settings,
      adminEmail: adminEmail || DEFAULT_ADMIN_EMAIL,
      // Keep empty unless this client session explicitly set a draft password
      adminPassword: result.settings.adminPassword?.trim() || '',
    },
  }
}

async function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function loadFromApi(defaults: SiteData, fresh = false): Promise<SiteData | null> {
  const token = getAuthToken()
  const qs = fresh ? `?fresh=1&_=${Date.now()}` : `?_=${Date.now()}`
  const res = await fetchWithTimeout(apiUrl(`/api/site-data${qs}`), {
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
  if (!res?.ok) return null
  try {
    const json = (await res.json()) as { ok: boolean; data: SiteData }
    if (json.ok && json.data) {
      return mergeSiteData(defaults, json.data)
    }
  } catch {
    // ignore
  }
  return null
}

export function loadFromLocalStorageSync(defaults?: SiteData): SiteData | null {
  if (typeof window === 'undefined') return null
  const base = defaults ?? createDefaultSiteData()
  try {
    const stored = localStorage.getItem(SITE_DATA_KEY)
    if (!stored) return null
    return mergeSiteData(base, JSON.parse(stored) as SiteData)
  } catch {
    return null
  }
}

/**
 * Read the live database. A failed request returns null instead of seed or cached content.
 */
export async function loadSiteData(): Promise<SiteData | null> {
  const defaults = createDefaultSiteData()

  const apiData = await loadFromApi(defaults)
  if (apiData) {
    return normalizeClientSiteData(apiData, defaults)
  }

  // Do not substitute seed content or an older browser copy when the database is unreachable.
  return null
}

/** Force-read from DB (bypass server cache) — use right after publish. */
export async function loadSiteDataFresh(): Promise<SiteData | null> {
  const defaults = createDefaultSiteData()
  const apiData = await loadFromApi(defaults, true)
  if (!apiData) return null
  return normalizeClientSiteData(apiData, defaults)
}

export function saveSiteDataLocal(data: SiteData) {
  try {
    const draft = {
      ...data,
      updatedAt: data.updatedAt ?? Date.now(),
      settings: {
        ...data.settings,
        adminPassword: data.settings.adminPassword?.trim() || '',
      },
    }
    const payload = getAuthToken() ? draft : stripHeavyEmbeddedMedia(draft)

    localStorage.setItem(SITE_DATA_KEY, JSON.stringify(payload))
    return true
  } catch {
    return false
  }
}

export function downloadSiteData(data: SiteData) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = 'site-data.json'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

export async function loginWithApi(
  email: string,
  password: string
): Promise<{ ok: boolean; error?: string; useFallback?: boolean; role?: string }> {
  try {
    const loginId = email.trim().toLowerCase()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), LOGIN_TIMEOUT_MS)
    let res: Response | null = null
    try {
      res = await fetch(apiUrl('/api/auth/login'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ email: loginId, username: loginId, password }),
        signal: controller.signal,
      })
    } catch {
      res = null
    } finally {
      clearTimeout(timer)
    }
    if (!res) {
      return { ok: false, useFallback: true, error: 'تعذر الاتصال بالسيرفر' }
    }

    let json: {
      ok?: boolean
      token?: string
      error?: string
      user?: { role?: string }
    } = {}
    try {
      json = (await res.json()) as typeof json
    } catch {
      return { ok: false, useFallback: true, error: 'تعذر الاتصال بالسيرفر' }
    }

    if (res.ok && json.ok && json.token) {
      if (!setAuthToken(json.token)) {
        return {
          ok: false,
          error:
            'تعذر حفظ جلسة الدخول في المتصفح. جرّب نافذة عادية (ليس وضع التصفّح الخاص) أو متصفحاً آخر.',
        }
      }
      const role = json.user?.role ?? 'admin'
      setAdminRole(role)
      return { ok: true, role }
    }

    const useFallback = res.status >= 500 || res.status === 404 || res.status === 503
    return {
      ok: false,
      useFallback,
      error: json.error ?? 'فشل تسجيل الدخول',
    }
  } catch {
    return { ok: false, useFallback: true, error: 'تعذر الاتصال بالسيرفر' }
  }
}

async function saveToStaticHosting(payload: SiteData): Promise<{
  ok: boolean
  message: string
  serverError?: boolean
} | null> {
  try {
    const res = await fetchWithTimeout(STATIC_SAVE_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!res) return null

    let json: { ok?: boolean; message?: string; error?: string } = {}
    try {
      json = (await res.json()) as typeof json
    } catch {
      if (res.status === 405 || res.status === 404) {
        return {
          ok: false,
          serverError: true,
          message:
            'السيرفر لا يقبل الحفظ — تأكد من رفع مجلد api وملف save-data.php مع صلاحيات كتابة لـ site-data.json',
        }
      }
      return null
    }

    if (res.ok && json.ok) {
      return { ok: true, message: json.message ?? 'تم النشر على الموقع بنجاح' }
    }

    if (res.status === 405 || res.status === 404) {
      return {
        ok: false,
        serverError: true,
        message:
          json.error ??
          'تعذر النشر — ارفع مجلد api من dist وتأكد أن PHP مفعّل على الاستضافة',
      }
    }
  } catch {
    return null
  }
  return null
}

const IMAGE_REQUEST_BUDGET = 140_000
/** One new image per request. A short gallery must not travel as a single body. */
const REQUEST_BUDGET = 160_000

function hasEmbedded(value?: string) {
  return Boolean(value?.startsWith('data:'))
}

function largestEmbeddedChars(data: SiteData): number {
  let max = 0
  const consider = (url?: string) => {
    if (url && url.startsWith('data:') && url.length > max) max = url.length
  }
  for (const product of data.products ?? []) {
    consider(product.image)
    for (const url of product.images ?? []) consider(url)
    consider(product.attachment?.data)
  }
  for (const category of data.categories ?? []) consider(category.image)
  for (const url of data.home?.slideImages ?? []) consider(url)
  consider(data.about?.image)
  return max
}

function proxyProductImage(id: string, index = 0) {
  const base = `/api/products/${encodeURIComponent(id)}/image`
  return index > 0 ? `${base}?i=${index}` : base
}

/** Replace embedded files with proxy URLs so a follow-up save does not upload them again. */
function withoutEmbeddedMedia(data: SiteData): SiteData {
  return {
    ...data,
    home: {
      ...data.home,
      slideImages: (data.home?.slideImages ?? []).map((url, index) =>
        hasEmbedded(url) ? `/api/site/slides/${index}/image` : url
      ),
    },
    categories: (data.categories ?? []).map((category) => ({
      ...category,
      image: hasEmbedded(category.image)
        ? `/api/categories/${encodeURIComponent(category.id)}/image`
        : category.image,
    })),
    products: (data.products ?? []).map((product) => ({
      ...product,
      image: hasEmbedded(product.image) ? proxyProductImage(product.id) : product.image,
      images: (product.images ?? []).map((url, index) =>
        hasEmbedded(url) ? proxyProductImage(product.id, index) : url
      ),
      attachment:
        product.attachment && hasEmbedded(product.attachment.data)
          ? {
              ...product.attachment,
              data: `/api/products/${encodeURIComponent(product.id)}/attachment`,
            }
          : product.attachment,
    })),
  }
}

async function shrinkDataUrl(url: string, cache: Map<string, Promise<string>>): Promise<string> {
  if (!hasEmbedded(url) || url.length <= IMAGE_REQUEST_BUDGET) return url
  let pending = cache.get(url)
  if (!pending) {
    pending = import('./imageFile').then(({ compressDataUrlForPublish }) =>
      compressDataUrlForPublish(url, IMAGE_REQUEST_BUDGET)
    )
    cache.set(url, pending)
  }
  return pending
}

async function shrinkEmbeddedMedia(data: SiteData): Promise<SiteData> {
  const cache = new Map<string, Promise<string>>()
  const shrink = (url?: string) => (url ? shrinkDataUrl(url, cache) : Promise.resolve(url ?? ''))
  const products = await Promise.all(
    (data.products ?? []).map(async (product) => ({
      ...product,
      image: await shrink(product.image),
      images: await Promise.all((product.images ?? []).map((url) => shrink(url))),
      attachment: product.attachment
        ? { ...product.attachment, data: await shrink(product.attachment.data) }
        : product.attachment,
    }))
  )
  const categories = await Promise.all(
    (data.categories ?? []).map(async (category) => ({
      ...category,
      image: await shrink(category.image),
    }))
  )
  const slideImages = await Promise.all((data.home?.slideImages ?? []).map((url) => shrink(url)))
  const aboutImage = data.about?.image
  return {
    ...data,
    products,
    categories,
    home: { ...data.home, slideImages },
    about: aboutImage && hasEmbedded(aboutImage) ? { ...data.about, image: '' } : data.about,
  }
}

function productImageList(product: Product): string[] {
  const images = (product.images ?? []).filter(Boolean)
  return images.length > 0 ? images : product.image ? [product.image] : []
}

/** One request must stay small, so a long gallery is sent as growing prefixes. */
function productImageWaves(product: Product): Product[] {
  const images = productImageList(product)
  const attachmentIsEmbedded = hasEmbedded(product.attachment?.data)
  if (!images.some(hasEmbedded) && !attachmentIsEmbedded) return []

  const proxyAttachment = product.attachment
    ? {
        ...product.attachment,
        data: `/api/products/${encodeURIComponent(product.id)}/attachment`,
      }
    : product.attachment

  const waves: Product[] = []
  let sent = 0
  while (sent < images.length) {
    let size = 12_000
    let next = sent
    while (next < images.length) {
      const extra = hasEmbedded(images[next]) ? images[next]!.length : 120
      if (next > sent && size + extra > REQUEST_BUDGET) break
      size += extra
      next += 1
    }
    if (next === sent) next = sent + 1
    const waveImages = images.slice(0, next).map((url, index) =>
      index < sent && hasEmbedded(url) ? proxyProductImage(product.id, index) : url
    )
    waves.push({
      ...product,
      image: waveImages[0] ?? '',
      images: waveImages,
      attachment: proxyAttachment,
    })
    sent = next
  }

  if (attachmentIsEmbedded) {
    const storedImages =
      waves.length > 0
        ? images.map((url, index) => (hasEmbedded(url) ? proxyProductImage(product.id, index) : url))
        : images
    waves.push({
      ...product,
      image: storedImages[0] ?? product.image,
      images: storedImages,
      attachment: product.attachment,
    })
  }
  return waves
}

/** Image uploads must not resend the catalog or the homepage slides. */
function categoriesForProduct(data: SiteData, product: Product) {
  return (data.categories ?? []).filter(
    (category) =>
      category.id === product.categoryId ||
      (Boolean(product.category) && category.slug === product.category)
  )
}

function mediaUploadBody(source: SiteData, overlay: Partial<SiteData>): SiteData {
  const home = { ...(overlay.home ?? source.home) }
  if (!overlay.home) delete (home as { slideImages?: string[] }).slideImages
  return {
    ...source,
    products: [],
    categories: [],
    managers: [],
    ...overlay,
    home,
  }
}

function slideWaves(slides: string[]): string[][] {
  const waves: string[][] = []
  let sent = 0
  while (sent < slides.length) {
    let size = 2_000
    let next = sent
    while (next < slides.length) {
      const extra = hasEmbedded(slides[next]) ? slides[next]!.length : 80
      if (next > sent && size + extra > REQUEST_BUDGET) break
      size += extra
      next += 1
    }
    if (next === sent) next = sent + 1
    waves.push(
      slides.slice(0, next).map((url, index) =>
        index < sent && hasEmbedded(url) ? `/api/site/slides/${index}/image` : url
      )
    )
    sent = next
  }
  return waves.filter((wave) => wave.some(hasEmbedded))
}

async function putSiteData(
  payload: SiteData,
  token: string,
  mode: 'full' | 'upsert',
  reindexIds: string[] = []
): Promise<{ ok: boolean; message: string; data?: SiteData }> {
  const body = JSON.stringify(payload)
  if (body.length > 1_200_000) {
    return {
      ok: false,
      message: 'هذه الدفعة ما زالت كبيرة. أعد النشر بعد تحديث الصفحة',
    }
  }
  const attempts = mode === 'upsert' ? 2 : 1
  let res: Response | null = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    res = await fetchWithTimeout(apiUrl('/api/site-data'), {
      method: 'PUT',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(mode === 'upsert' ? { 'x-publish-mode': 'upsert' } : {}),
        ...(reindexIds.length > 0 ? { 'x-reindex-ids': reindexIds.slice(0, 40).join(',') } : {}),
      },
      body,
    })
    if (res) break
  }

  if (!res) {
    return { ok: false, message: 'انتهت مهلة النشر — أعد المحاولة' }
  }

  const raw = await res.text()
  let json: { ok?: boolean; message?: string; error?: string; data?: SiteData } = {}
  try {
    json = raw ? (JSON.parse(raw) as typeof json) : {}
  } catch {
    return {
      ok: false,
      message:
        res.status === 413
          ? 'السيرفر رفض هذه الدفعة لأن حجمها كبير. أعد المحاولة'
          : `فشل النشر (رمز ${res.status}) — أعد المحاولة`,
    }
  }

  if (res.ok && json.ok) {
    return { ok: true, message: json.message ?? 'تم النشر على قاعدة البيانات', data: payload }
  }
  if (res.status === 401) {
    setAuthToken(null)
    return { ok: false, message: 'انتهت الجلسة. سجّل الدخول مجدداً' }
  }
  return { ok: false, message: json.error ?? `فشل النشر على السيرفر (${res.status})` }
}

export async function deleteProductsOnServer(
  ids: string[]
): Promise<{ ok: boolean; message: string; deleted: number }> {
  const token = getAuthToken()
  if (!token) {
    return { ok: false, message: 'انتهت الجلسة. سجّل الدخول مجدداً ثم أعد الحذف', deleted: 0 }
  }

  const res = await fetchWithTimeout(apiUrl('/api/products/delete'), {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ids }),
  })

  if (!res) {
    return { ok: false, message: 'انتهت مهلة الحذف — لم يُحذف شيء. أعد المحاولة', deleted: 0 }
  }

  const raw = await res.text()
  let json: { ok?: boolean; error?: string; message?: string; deleted?: number } = {}
  try {
    json = raw ? (JSON.parse(raw) as typeof json) : {}
  } catch {
    return { ok: false, message: 'السيرفر لم يؤكد الحذف. لم يُحذف شيء', deleted: 0 }
  }

  if (res.status === 401) {
    setAuthToken(null)
    return { ok: false, message: 'انتهت الجلسة. سجّل الدخول مجدداً ثم أعد الحذف', deleted: 0 }
  }

  if (res.ok && json.ok && (json.deleted ?? 0) > 0) {
    return { ok: true, message: json.message ?? 'تم حذف العمل من قاعدة البيانات', deleted: json.deleted ?? 0 }
  }

  return { ok: false, message: json.error ?? 'فشل حذف العمل من قاعدة البيانات', deleted: 0 }
}

export async function deleteCategoryOnServer(
  id: string,
  slug?: string
): Promise<{ ok: boolean; message: string; deleted: number; missing?: boolean }> {
  const token = getAuthToken()
  if (!token) {
    return { ok: false, message: 'انتهت الجلسة. سجّل الدخول مجدداً ثم أعد الحذف', deleted: 0 }
  }

  const res = await fetchWithTimeout(apiUrl('/api/categories/delete'), {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ id, slug }),
  })

  if (!res) {
    return { ok: false, message: 'انتهت مهلة الحذف — لم يُحذف شيء. أعد المحاولة', deleted: 0 }
  }

  const raw = await res.text()
  let json: { ok?: boolean; error?: string; message?: string; deleted?: number } = {}
  try {
    json = raw ? (JSON.parse(raw) as typeof json) : {}
  } catch {
    return { ok: false, message: 'السيرفر لم يؤكد الحذف. لم يُحذف شيء', deleted: 0 }
  }

  if (res.status === 401) {
    setAuthToken(null)
    return { ok: false, message: 'انتهت الجلسة. سجّل الدخول مجدداً ثم أعد الحذف', deleted: 0 }
  }

  if (res.status === 404) {
    return {
      ok: false,
      missing: true,
      message: json.error ?? 'التصنيف غير موجود في قاعدة البيانات',
      deleted: 0,
    }
  }

  if (res.ok && json.ok && (json.deleted ?? 0) > 0) {
    return { ok: true, message: json.message ?? 'تم حذف التصنيف من قاعدة البيانات', deleted: json.deleted ?? 0 }
  }

  return { ok: false, message: json.error ?? 'فشل حذف التصنيف من قاعدة البيانات', deleted: 0 }
}

export async function publishSiteData(
  data: SiteData
): Promise<{ ok: boolean; message: string; data?: SiteData }> {
  const token = getAuthToken()
  let payload: SiteData = {
    ...data,
    updatedAt: Date.now(),
    settings: {
      ...data.settings,
      adminPassword: '',
    },
  }

  let embeddedCount = countEmbeddedImages(payload)
  let estimated = estimateSiteDataSize(payload)
  const sizeBeforeCompress = estimated
  let didCompress = false

  if (embeddedCount > 0 && (estimated > 800_000 || largestEmbeddedChars(payload) > 500_000)) {
    try {
      const { prepareSiteDataForPublish } = await import('./publishCompress')
      payload = await prepareSiteDataForPublish(payload)
      embeddedCount = countEmbeddedImages(payload)
      estimated = estimateSiteDataSize(payload)
      didCompress = estimated < sizeBeforeCompress
    } catch (err) {
      console.warn('[publish] auto-compress failed', err)
    }
  }

  const oversizedAttachment = (payload.products ?? []).find(
    (product) => (product.attachment?.data?.length ?? 0) > 1_500_000
  )
  if (oversizedAttachment) {
    return {
      ok: false,
      message: `ملف «${oversizedAttachment.attachment?.name || oversizedAttachment.title?.ar || 'المرفق'}» كبير جداً. استخدم ملفاً أصغر من 1.5 ميغابايت`,
    }
  }

  if (!token) {
    if (isVercelHost()) {
      return {
        ok: false,
        message:
          'لا توجد جلسة نشر — سجّل الخروج ثم الدخول مجدداً ثم اضغط «نشر على الموقع»',
      }
    }
  } else {
    try {
      payload = await shrinkEmbeddedMedia(payload)
      const stillHuge = [...(payload.products ?? [])].flatMap((product) => [
        product.image,
        ...(product.images ?? []),
        product.attachment?.data,
      ]).find((url) => hasEmbedded(url) && (url?.length ?? 0) > 1_200_000)
      if (stillHuge) {
        return {
          ok: false,
          message: 'إحدى الصور ما زالت كبيرة بعد الضغط. استخدم صورة أصغر ثم أعد النشر',
        }
      }

      const base = withoutEmbeddedMedia(payload)
      const waves = (payload.products ?? []).flatMap((product) => productImageWaves(product))
      const categoryUploads = (payload.categories ?? []).filter((category) => hasEmbedded(category.image))
      const slides = slideWaves(payload.home?.slideImages ?? [])

      const send = async (body: SiteData, mode: 'full' | 'upsert') => putSiteData(body, token, mode)

      const hasMediaUploads = waves.length > 0 || categoryUploads.length > 0 || slides.length > 0
      if (!hasMediaUploads) {
        const done = await send(payload, 'full')
        if (done.ok) saveSiteDataLocal(done.data ?? payload)
        return done
      }

      const textSave = await send(base, 'full')
      if (!textSave.ok) return textSave

      for (let index = 0; index < waves.length; index++) {
        const partial = await send(
          mediaUploadBody(base, {
            products: [waves[index]!],
            categories: categoriesForProduct(base, waves[index]!),
          }),
          'upsert'
        )
        if (!partial.ok) {
          return {
            ok: false,
            message: `تم حفظ التصنيف ونصوص الصفحة، وتعذر رفع الصور (${index + 1}/${waves.length}): ${partial.message}`,
          }
        }
      }

      if (categoryUploads.length > 0) {
        for (const category of categoryUploads) {
          const saved = await send(mediaUploadBody(base, { categories: [category] }), 'upsert')
          if (!saved.ok) {
            return {
              ok: false,
              message: `تم حفظ التصنيف، وتعذر رفع صورته: ${saved.message}`,
            }
          }
        }
      }

      for (const wave of slides) {
        const slideSave = await send(
          mediaUploadBody(base, { home: { ...base.home, slideImages: wave } }),
          'upsert'
        )
        if (!slideSave.ok) {
          return {
            ok: false,
            message: `تم حفظ نصوص الصفحة الرئيسية، وتعذر رفع صور السلايدر: ${slideSave.message}`,
          }
        }
      }

      const reindexIds = [...new Set(waves.map((product) => product.id))]
      const done = await putSiteData(base, token, 'full', reindexIds)
      if (done.ok) saveSiteDataLocal(base)
      return {
        ...done,
        message: done.ok && didCompress
          ? 'تم النشر على قاعدة البيانات (تم ضغط الصور تلقائياً)'
          : done.message,
      }
    } catch {
      return { ok: false, message: 'تعذر الاتصال بالسيرفر أثناء النشر' }
    }
  }

  const saved = saveSiteDataLocal(payload)
  if (!saved) {
    return {
      ok: false,
      message: 'تعذر الحفظ — حجم البيانات كبير. استخدم روابط صور',
    }
  }

  // PHP only works on cPanel/Apache — skip dead 405 calls on Vercel
  if (!isVercelHost()) {
    const staticSave = await saveToStaticHosting(payload)
    if (staticSave?.ok) {
      return { ...staticSave, data: payload }
    }
    if (staticSave?.serverError) {
      return { ok: false, message: staticSave.message }
    }

    downloadSiteData(payload)
    return {
      ok: true,
      message:
        'تم الحفظ محلياً فقط — لم يُرفع على السيرفر. حمّل site-data.json أو فعّل PHP',
      data: payload,
    }
  }

  return {
    ok: false,
    message:
      'لا توجد جلسة نشر — سجّل الخروج ثم الدخول مجدداً ثم اضغط «نشر على الموقع»',
  }
}

export function normalizeWhatsAppPhone(raw: string): string {
  let digits = (raw || '').replace(/\D/g, '')
  if (!digits) return ''
  if (digits.startsWith('00')) digits = digits.slice(2)
  // رقم عراقي محلي مثل 07xxxxxxxx → 9647xxxxxxxx
  if (digits.startsWith('0') && digits.length >= 10) {
    digits = `964${digits.slice(1)}`
  }
  return digits
}

export function getWhatsAppUrl(
  contact: SiteData['contact'],
  lang: 'ar' | 'en',
  customText?: string
) {
  const phone = normalizeWhatsAppPhone(contact.whatsapp)
  const text = encodeURIComponent(customText ?? contact.whatsappMessage[lang] ?? '')
  if (!phone) return 'https://wa.me/?text=' + text
  return `https://api.whatsapp.com/send?phone=${phone}&text=${text}`
}

export function openWhatsApp(url: string) {
  if (typeof window === 'undefined') return
  const opened = window.open(url, '_blank', 'noopener,noreferrer')
  // بعض المتصفحات تمنع النوافذ المنبثقة من زر النموذج
  if (!opened || opened.closed || typeof opened.closed === 'undefined') {
    window.location.assign(url)
  }
}

export interface ContactFormPayload {
  name: string
  email: string
  phone: string
  message: string
}

export function buildContactWhatsAppMessage(
  payload: ContactFormPayload,
  lang: 'ar' | 'en'
): string {
  const lines =
    lang === 'ar'
      ? [
          'السلام عليكم،',
          'أرغب بالتواصل معكم عبر الموقع:',
          '',
          `الاسم: ${payload.name}`,
          payload.email.trim() ? `البريد: ${payload.email.trim()}` : null,
          payload.phone.trim() ? `الهاتف: ${payload.phone.trim()}` : null,
          '',
          `الرسالة:\n${payload.message}`,
        ]
      : [
          'Hello,',
          'I would like to contact you via your website:',
          '',
          `Name: ${payload.name}`,
          payload.email.trim() ? `Email: ${payload.email.trim()}` : null,
          payload.phone.trim() ? `Phone: ${payload.phone.trim()}` : null,
          '',
          `Message:\n${payload.message}`,
        ]

  return lines.filter(Boolean).join('\n')
}

export function getContactFormWhatsAppUrl(
  contact: SiteData['contact'],
  lang: 'ar' | 'en',
  payload: ContactFormPayload
) {
  return getWhatsAppUrl(contact, lang, buildContactWhatsAppMessage(payload, lang))
}
