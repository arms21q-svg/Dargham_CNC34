import { Prisma } from '@prisma/client'
import { prisma } from './db'
import {
  configFromSiteData,
  categoryFromSiteData,
  managerFromSiteData,
  productFromSiteData,
} from './mappers'
import { isProxyMediaUrl } from './mediaUrls'
import { attachmentColumnsExist } from './attachmentSchema'
import type { SiteData } from '../src/types/siteData'

type ProductRow = ReturnType<typeof productFromSiteData>
type ManagerRow = ReturnType<typeof managerFromSiteData>
type CategoryRow = ReturnType<typeof categoryFromSiteData>

/** Last occurrence wins — prevents createMany unique(id) failures. */
function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const map = new Map<string, T>()
  for (const item of items) {
    map.set(item.id, item)
  }
  return [...map.values()]
}

const WRITE_BATCH_SIZE = 15
/** Supabase pooler + large base64 payloads need headroom under Vercel 60s limit. */
const SYNC_TX_TIMEOUT_MS = 55_000
const SYNC_TX_MAX_WAIT_MS = 15_000

async function runInBatches<T>(
  items: T[],
  batchSize: number,
  run: (item: T) => Promise<unknown>
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    const batch = items.slice(i, i + batchSize)
    await Promise.all(batch.map(run))
  }
}

async function createManyInBatches<T extends Record<string, unknown>>(
  items: T[],
  batchSize: number,
  create: (chunk: T[]) => Promise<unknown>
): Promise<void> {
  for (let i = 0; i < items.length; i += batchSize) {
    await create(items.slice(i, i + batchSize))
  }
}

/** Never overwrite stored base64/URL with public proxy paths from a stripped client payload. */
function preserveStoredMedia(incoming: string, stored: string): string {
  if (incoming && !isProxyMediaUrl(incoming)) return incoming
  if (stored && !isProxyMediaUrl(stored)) return stored
  return incoming || stored
}

function preserveStoredGallery(incoming: string[], stored: string[]): string[] {
  if (incoming.length === 0) return stored
  const merged = incoming.map((url, i) => preserveStoredMedia(url, stored[i] ?? ''))
  const hasRealIncoming = merged.some((u) => u && !isProxyMediaUrl(u))
  if (!hasRealIncoming && stored.some((u) => u && !isProxyMediaUrl(u))) {
    return stored
  }
  return merged.filter(Boolean)
}

function applyStoredProductMedia(
  row: ProductRow,
  prev: { image: string; images: string[] }
): ProductRow {
  return {
    ...row,
    image: preserveStoredMedia(row.image, prev.image),
    images: preserveStoredGallery(row.images, prev.images),
  }
}

function sameStringArray(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every((v, i) => v === right[i])
}

function applyStoredCategoryMedia(
  row: CategoryRow,
  prev: { image: string }
): CategoryRow {
  return {
    ...row,
    image: preserveStoredMedia(row.image, prev.image),
  }
}

function categoryContentEqual(
  prev: {
    slug: string
    titleAr: string
    titleEn: string
    descriptionAr: string
    descriptionEn: string
    image: string
    enabled: boolean
    sortOrder: number
  },
  next: CategoryRow
): boolean {
  return (
    prev.slug === next.slug &&
    prev.titleAr === next.titleAr &&
    prev.titleEn === next.titleEn &&
    prev.descriptionAr === next.descriptionAr &&
    prev.descriptionEn === next.descriptionEn &&
    prev.image === next.image &&
    prev.enabled === next.enabled &&
    prev.sortOrder === next.sortOrder
  )
}

function productContentEqual(
  prev: {
    titleAr: string
    titleEn: string
    descriptionAr: string
    descriptionEn: string
    category: string
    categoryId: string | null
    displayNumber: number
    image: string
    images: string[]
    materialsAr: string
    materialsEn: string
    dimensionsAr: string
    dimensionsEn: string
    featured: boolean
    published: boolean
    colors: string[]
    sortOrder: number
    attachmentData?: string
    attachmentName?: string
    attachmentMime?: string
    attachmentSize?: number
  },
  next: ProductRow
): boolean {
  return (
    prev.titleAr === next.titleAr &&
    prev.titleEn === next.titleEn &&
    prev.descriptionAr === next.descriptionAr &&
    prev.descriptionEn === next.descriptionEn &&
    prev.category === next.category &&
    (prev.categoryId ?? null) === (next.categoryId ?? null) &&
    prev.displayNumber === next.displayNumber &&
    prev.image === next.image &&
    sameStringArray(prev.images, next.images) &&
    prev.materialsAr === next.materialsAr &&
    prev.materialsEn === next.materialsEn &&
    prev.dimensionsAr === next.dimensionsAr &&
    prev.dimensionsEn === next.dimensionsEn &&
    prev.featured === next.featured &&
    prev.published === next.published &&
    sameStringArray(prev.colors, next.colors) &&
    prev.sortOrder === next.sortOrder &&
    (prev.attachmentData ?? '') === (next.attachmentData ?? '') &&
    (prev.attachmentName ?? '') === (next.attachmentName ?? '') &&
    (prev.attachmentMime ?? '') === (next.attachmentMime ?? '') &&
    (prev.attachmentSize ?? 0) === (next.attachmentSize ?? 0)
  )
}

function stripAttachmentFields<T extends Record<string, unknown>>(row: T): T {
  const copy = { ...row }
  delete copy.attachmentData
  delete copy.attachmentName
  delete copy.attachmentMime
  delete copy.attachmentSize
  return copy
}

function managerContentEqual(
  prev: {
    nameAr: string
    nameEn: string
    roleAr: string
    roleEn: string
    phone: string
    whatsapp: string | null
    sortOrder: number
  },
  next: ManagerRow
): boolean {
  return (
    prev.nameAr === next.nameAr &&
    prev.nameEn === next.nameEn &&
    prev.roleAr === next.roleAr &&
    prev.roleEn === next.roleEn &&
    prev.phone === next.phone &&
    (prev.whatsapp ?? null) === (next.whatsapp ?? null) &&
    prev.sortOrder === next.sortOrder
  )
}

export type SyncSiteDataResult = {
  needsReindex: string[]
  changedProducts: number
  changedManagers: number
}

/**
 * Fast differential publish: update config, then only create/update/delete
 * products & managers that actually changed. Preserves image vectors when
 * the image URL is unchanged.
 */
export async function syncSiteDataToDb(
  body: SiteData,
  passwordHash: string,
  options?: { upsertOnly?: boolean }
): Promise<SyncSiteDataResult> {
  const categories = (body.categories ?? []).map((c, i) => categoryFromSiteData(c, i))
  const uniqueProducts = dedupeById(body.products)
  let products = uniqueProducts.map((p, i) =>
    productFromSiteData(p, i, body.categories ?? [])
  )
  const managers = dedupeById(body.managers).map((m, i) => managerFromSiteData(m, i))

  const attachmentsEnabled = await attachmentColumnsExist()

  const existingProductSelect = {
    id: true,
    titleAr: true,
    titleEn: true,
    descriptionAr: true,
    descriptionEn: true,
    category: true,
    categoryId: true,
    displayNumber: true,
    image: true,
    images: true,
    materialsAr: true,
    materialsEn: true,
    dimensionsAr: true,
    dimensionsEn: true,
    featured: true,
    published: true,
    colors: true,
    sortOrder: true,
    ...(attachmentsEnabled
      ? {
          attachmentData: true,
          attachmentName: true,
          attachmentMime: true,
          attachmentSize: true,
        }
      : {}),
  } as const

  const [existingConfig, existingProducts, existingManagers, existingCategories] =
    await Promise.all([
    prisma.siteConfig.findUnique({
      where: { id: 1 },
      select: { slideImages: true },
    }),
    prisma.product.findMany({
      select: existingProductSelect,
    }),
    prisma.manager.findMany({
      select: {
        id: true,
        nameAr: true,
        nameEn: true,
        roleAr: true,
        roleEn: true,
        phone: true,
        whatsapp: true,
        sortOrder: true,
      },
    }),
    prisma.portfolioCategory.findMany({
      select: {
        id: true,
        slug: true,
        titleAr: true,
        titleEn: true,
        descriptionAr: true,
        descriptionEn: true,
        image: true,
        enabled: true,
        sortOrder: true,
      },
    }),
  ])

  const slugToDbCategoryId = new Map(existingCategories.map((c) => [c.slug, c.id]))
  const categoryIdRemap = new Map<string, string>()

  for (const c of categories) {
    const dbId = slugToDbCategoryId.get(c.slug)
    if (dbId && dbId !== c.id) categoryIdRemap.set(c.id, dbId)
  }

  const normalizedCategories = categories.flatMap((c) => {
    const dbId = slugToDbCategoryId.get(c.slug)
    if (dbId && dbId !== c.id) return []
    return [c]
  })

  products = products.map((p) => {
    let categoryId = p.categoryId ?? null
    if (categoryId && categoryIdRemap.has(categoryId)) {
      categoryId = categoryIdRemap.get(categoryId)!
    } else if (!categoryId) {
      categoryId = slugToDbCategoryId.get(p.category) ?? null
    }
    return categoryId === (p.categoryId ?? null) ? p : { ...p, categoryId }
  })

  if (!attachmentsEnabled) {
    products = products.map((p) => stripAttachmentFields(p))
  }

  const configData = configFromSiteData(body, passwordHash)
  if (existingConfig?.slideImages?.length) {
    configData.slideImages = preserveStoredGallery(
      configData.slideImages,
      existingConfig.slideImages
    )
  }

  const prevProductById = new Map(existingProducts.map((p) => [p.id, p]))
  const prevManagerById = new Map(existingManagers.map((m) => [m.id, m]))
  const prevCategoryById = new Map(existingCategories.map((c) => [c.id, c]))
  const nextProductIds = new Set(products.map((p) => p.id))
  const nextManagerIds = new Set(managers.map((m) => m.id))
  const nextCategoryIds = new Set(normalizedCategories.map((c) => c.id))

  const upsertOnly = options?.upsertOnly === true
  const categoryIdsToDelete = upsertOnly
    ? []
    : existingCategories.filter((c) => !nextCategoryIds.has(c.id)).map((c) => c.id)
  const productIdsToDelete = upsertOnly
    ? []
    : existingProducts.filter((p) => !nextProductIds.has(p.id)).map((p) => p.id)
  const managerIdsToDelete = upsertOnly
    ? []
    : existingManagers.filter((m) => !nextManagerIds.has(m.id)).map((m) => m.id)

  const categoriesToCreate: CategoryRow[] = []
  const categoriesToUpdate: CategoryRow[] = []

  for (const c of normalizedCategories) {
    const prev = prevCategoryById.get(c.id)
    const row = prev ? applyStoredCategoryMedia(c, prev) : c
    if (!prev) {
      categoriesToCreate.push(row)
      continue
    }
    if (categoryContentEqual(prev, row)) continue
    categoriesToUpdate.push(row)
  }

  const productsToCreate: ProductRow[] = []
  const productsToUpdate: ProductRow[] = []
  const needsReindex: string[] = []

  for (const p of products) {
    const prev = prevProductById.get(p.id)
    let row = prev ? applyStoredProductMedia(p, prev) : p
    if (
      prev &&
      attachmentsEnabled &&
      row.attachmentData?.includes('/attachment') &&
      'attachmentData' in prev &&
      prev.attachmentData
    ) {
      row = {
        ...row,
        attachmentData: prev.attachmentData,
        attachmentName: prev.attachmentName || row.attachmentName,
        attachmentMime: prev.attachmentMime || row.attachmentMime,
        attachmentSize: prev.attachmentSize || row.attachmentSize,
      }
    }
    if (!prev) {
      productsToCreate.push(row)
      if (row.image && !isProxyMediaUrl(row.image)) needsReindex.push(row.id)
      continue
    }
    if (productContentEqual(prev, row)) continue
    productsToUpdate.push(row)
    if (prev.image !== row.image && row.image && !isProxyMediaUrl(row.image)) {
      needsReindex.push(row.id)
    }
  }

  const managersToCreate: ManagerRow[] = []
  const managersToUpdate: ManagerRow[] = []

  for (const m of managers) {
    const prev = prevManagerById.get(m.id)
    if (!prev) {
      managersToCreate.push(m)
      continue
    }
    if (managerContentEqual(prev, m)) continue
    managersToUpdate.push(m)
  }

  await prisma.$transaction(
    async (tx) => {
      await tx.siteConfig.update({
        where: { id: 1 },
        data: {
          ...configData,
          floatLinks: configData.floatLinks as Prisma.InputJsonValue,
          about: configData.about as Prisma.InputJsonValue,
        },
      })

      if (productIdsToDelete.length > 0) {
        await tx.product.deleteMany({ where: { id: { in: productIdsToDelete } } })
      }
      if (categoryIdsToDelete.length > 0) {
        await tx.product.deleteMany({ where: { categoryId: { in: categoryIdsToDelete } } })
        await tx.portfolioCategory.deleteMany({ where: { id: { in: categoryIdsToDelete } } })
      }
      if (managerIdsToDelete.length > 0) {
        await tx.manager.deleteMany({ where: { id: { in: managerIdsToDelete } } })
      }

      if (categoriesToCreate.length > 0) {
        await createManyInBatches(dedupeById(categoriesToCreate), WRITE_BATCH_SIZE, (chunk) =>
          tx.portfolioCategory.createMany({ data: chunk, skipDuplicates: true })
        )
      }
      if (productsToCreate.length > 0) {
        await runInBatches(dedupeById(productsToCreate), WRITE_BATCH_SIZE, (p) =>
          tx.product.upsert({
            where: { id: p.id },
            create: p,
            update: {
              ...p,
              imageHash: null,
              imageVector: Prisma.DbNull,
              indexedAt: null,
            },
          })
        )
      }
      if (managersToCreate.length > 0) {
        await createManyInBatches(dedupeById(managersToCreate), WRITE_BATCH_SIZE, (chunk) =>
          tx.manager.createMany({ data: chunk, skipDuplicates: true })
        )
      }

      if (categoriesToUpdate.length > 0) {
        await runInBatches(categoriesToUpdate, WRITE_BATCH_SIZE, (c) =>
          tx.portfolioCategory.update({ where: { id: c.id }, data: c })
        )
      }

      if (productsToUpdate.length > 0) {
        await runInBatches(productsToUpdate, WRITE_BATCH_SIZE, (p) => {
          const prev = prevProductById.get(p.id)!
          const imageChanged = prev.image !== p.image
          return tx.product.update({
            where: { id: p.id },
            data: imageChanged
              ? {
                  ...p,
                  imageHash: null,
                  imageVector: Prisma.DbNull,
                  indexedAt: null,
                }
              : p,
          })
        })
      }

      if (managersToUpdate.length > 0) {
        await runInBatches(managersToUpdate, WRITE_BATCH_SIZE, (m) =>
          tx.manager.update({ where: { id: m.id }, data: m })
        )
      }
    },
    { timeout: SYNC_TX_TIMEOUT_MS, maxWait: SYNC_TX_MAX_WAIT_MS }
  )

  return {
    needsReindex,
    changedProducts:
      productsToCreate.length + productsToUpdate.length + productIdsToDelete.length,
    changedManagers:
      managersToCreate.length + managersToUpdate.length + managerIdsToDelete.length,
  }
}
