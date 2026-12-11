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
import { uniqueSlug } from '../src/utils/slug'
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

function slideProxyIndex(url: string): number | null {
  const match = url.match(/\/api\/site\/slides\/(\d+)\/image(?:\?.*)?$/)
  if (!match) return null
  const index = Number(match[1])
  return Number.isInteger(index) && index >= 0 ? index : null
}

function sameStringArray(a: string[] | undefined, b: string[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return left.every((v, i) => v === right[i])
}

function categoryContentEqual(
  prev: {
    slug: string
    titleAr: string
    titleEn: string
    descriptionAr: string
    descriptionEn: string
    image?: string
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
    (!next.image || isProxyMediaUrl(next.image) || prev.image === next.image) &&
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
    image?: string
    images?: string[]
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
    (!next.image || isProxyMediaUrl(next.image) || prev.image === next.image) &&
    (next.images === undefined ||
      next.images.every((url) => !url || isProxyMediaUrl(url)) ||
      sameStringArray(prev.images, next.images)) &&
    prev.materialsAr === next.materialsAr &&
    prev.materialsEn === next.materialsEn &&
    prev.dimensionsAr === next.dimensionsAr &&
    prev.dimensionsEn === next.dimensionsEn &&
    prev.featured === next.featured &&
    prev.published === next.published &&
    sameStringArray(prev.colors, next.colors) &&
    prev.sortOrder === next.sortOrder &&
    attachmentUnchanged(prev, next)
  )
}

function attachmentUnchanged(
  prev: {
    attachmentData?: string
    attachmentName?: string
    attachmentMime?: string
    attachmentSize?: number
  },
  next: ProductRow
): boolean {
  const incoming = next.attachmentData ?? ''
  const keepStored = !incoming || isProxyMediaUrl(incoming) || incoming.includes('/attachment')
  if (!keepStored) return false
  return (
    (prev.attachmentName ?? '') === (next.attachmentName ?? '') &&
    (prev.attachmentMime ?? '') === (next.attachmentMime ?? '') &&
    (prev.attachmentSize ?? 0) === (next.attachmentSize ?? 0)
  )
}

function withoutCategoryImage(row: CategoryRow): CategoryRow {
  const next = { ...row }
  delete (next as { image?: string }).image
  return next
}

function categoryUpdateData(row: CategoryRow): Omit<CategoryRow, 'id'> {
  const { id: _id, ...rest } = row
  if (!row.image || isProxyMediaUrl(row.image)) {
    delete (rest as { image?: string }).image
  }
  return rest
}

/** The only unique category fields are id and slug. Descriptions may repeat. */
function assignUniqueCategorySlugs<T extends { id: string; slug: string }>(
  rows: T[],
  existing: Array<{ id: string; slug: string }>
): T[] {
  const taken = new Set(existing.map((row) => row.slug))
  const ownSlug = new Map(existing.map((row) => [row.id, row.slug]))
  return rows.map((row) => {
    const current = ownSlug.get(row.id)
    const slug = uniqueSlug(row.slug || 'category', taken, current)
    if (current) taken.delete(current)
    taken.add(slug)
    return slug === row.slug ? row : { ...row, slug }
  })
}

function isRealMediaUrl(url: string | undefined): boolean {
  return Boolean(url && !isProxyMediaUrl(url))
}

/** Prisma must not write proxy slots. Mixed galleries are patched in SQL instead. */
function prismaProductWrite(row: ProductRow): ProductRow {
  const next = { ...row }
  const images = next.images ?? []
  const realGallery = images.some((url) => isRealMediaUrl(url))
  const proxyGallery = images.some((url) => !isRealMediaUrl(url))
  if (!isRealMediaUrl(next.image)) delete (next as { image?: string }).image
  if (!realGallery || proxyGallery) delete (next as { images?: string[] }).images
  if (!next.attachmentData?.startsWith('data:')) {
    delete (next as { attachmentData?: string }).attachmentData
  }
  return next
}

function rowForCreate(row: ProductRow): ProductRow {
  const images = (row.images ?? []).filter((url) => isRealMediaUrl(url))
  return {
    ...row,
    image: isRealMediaUrl(row.image) ? row.image : (images[0] ?? ''),
    images,
    attachmentData: row.attachmentData?.startsWith('data:') ? row.attachmentData : '',
  }
}

function galleryNeedsSqlMerge(row: ProductRow): boolean {
  const images = row.images ?? []
  return images.some((url) => isRealMediaUrl(url)) && images.some((url) => !isRealMediaUrl(url))
}

/** Keep stored slide files in Postgres and write only the new ones. */
async function mergeSlidesWithoutReload(
  tx: Prisma.TransactionClient,
  incoming: string[]
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "SiteConfig" AS s
    SET "slideImages" = (
      SELECT COALESCE(array_agg(mapped.val ORDER BY mapped.ord), ARRAY[]::text[])
      FROM (
        SELECT
          t.ord,
          CASE
            WHEN t.inc IS NULL OR btrim(t.inc) = '' THEN NULL
            WHEN substring(t.inc from '/api/site/slides/([0-9]+)/image') IS NOT NULL
              THEN s."slideImages"[
                (substring(t.inc from '/api/site/slides/([0-9]+)/image'))::int + 1
              ]
            WHEN left(btrim(t.inc), 5) = '/api/' THEN NULL
            ELSE t.inc
          END AS val
        FROM unnest(ARRAY[${Prisma.join(incoming)}]::text[]) WITH ORDINALITY AS t(inc, ord)
      ) AS mapped
      WHERE mapped.val IS NOT NULL AND btrim(mapped.val) <> ''
    )
    WHERE s.id = 1
  `
}

/** Keep already-stored bytes in Postgres. Only the new data URL is sent from Node. */
async function mergeGalleryWithoutReload(
  tx: Prisma.TransactionClient,
  row: ProductRow
): Promise<void> {
  const incomingImage = row.image ?? ''
  const incomingImages = row.images ?? []
  await tx.$executeRaw`
    UPDATE "Product" AS p
    SET
      image = CASE
        WHEN ${incomingImage} <> '' AND left(${incomingImage}, 5) <> '/api/' THEN ${incomingImage}
        ELSE p.image
      END,
      images = (
        SELECT COALESCE(array_agg(mapped.val ORDER BY mapped.ord), ARRAY[]::text[])
        FROM (
          SELECT
            t.ord,
            CASE
              WHEN t.inc IS NULL OR btrim(t.inc) = '' THEN NULL
              WHEN left(btrim(t.inc), 5) = '/api/' THEN p.images[t.ord::int]
              ELSE t.inc
            END AS val
          FROM unnest(ARRAY[${Prisma.join(incomingImages)}]::text[]) WITH ORDINALITY AS t(inc, ord)
        ) AS mapped
        WHERE mapped.val IS NOT NULL AND btrim(mapped.val) <> ''
      )
    WHERE p.id = ${row.id}
  `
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
  options?: { upsertOnly?: boolean; skipConfig?: boolean }
): Promise<SyncSiteDataResult> {
  const categories = (body.categories ?? []).map((c, i) => categoryFromSiteData(c, i))
  const uniqueProducts = dedupeById(body.products)
  let products = uniqueProducts.map((p, i) =>
    productFromSiteData(p, i, body.categories ?? [])
  )
  const managers = dedupeById(body.managers).map((m, i) => managerFromSiteData(m, i))

  const attachmentsEnabled = await attachmentColumnsExist()

  const incomingSlides = Array.isArray(body.home?.slideImages) ? body.home.slideImages : null
  const slidesAreOrderedProxies =
    Array.isArray(incomingSlides) &&
    incomingSlides.every((url, index) => slideProxyIndex(url) === index)

  const existingProductSelect = {
    id: true,
    titleAr: true,
    titleEn: true,
    descriptionAr: true,
    descriptionEn: true,
    category: true,
    categoryId: true,
    displayNumber: true,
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
          attachmentName: true,
          attachmentMime: true,
          attachmentSize: true,
        }
      : {}),
  } as const

  const skipConfig = options?.skipConfig === true
  const [slideCountRows, existingProducts, existingManagers, existingCategories] =
    await Promise.all([
    !skipConfig && slidesAreOrderedProxies
      ? prisma.$queryRaw<Array<{ count: number }>>`
          SELECT COALESCE(array_length("slideImages", 1), 0)::int AS count
          FROM "SiteConfig"
          WHERE id = 1
        `
      : Promise.resolve([] as Array<{ count: number }>),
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
        enabled: true,
        sortOrder: true,
      },
    }),
  ])

  const slugToDbCategoryId = new Map(existingCategories.map((c) => [c.slug, c.id]))
  const normalizedCategories = assignUniqueCategorySlugs(categories, existingCategories)

  const knownCategoryIds = new Set([
    ...existingCategories.map((c) => c.id),
    ...normalizedCategories.map((c) => c.id),
  ])

  const slugByCategoryId = new Map(normalizedCategories.map((category) => [category.id, category.slug]))
  products = products.map((p) => {
    let categoryId = p.categoryId ?? null
    if (!categoryId || !knownCategoryIds.has(categoryId)) {
      categoryId = slugToDbCategoryId.get(p.category) ?? null
    }
    const slug = categoryId ? slugByCategoryId.get(categoryId) : undefined
    const next = categoryId === (p.categoryId ?? null) ? p : { ...p, categoryId }
    return slug && slug !== next.category ? { ...next, category: slug } : next
  })

  if (!attachmentsEnabled) {
    products = products.map((p) => stripAttachmentFields(p))
  }

  const configData = configFromSiteData(body, passwordHash)
  let slidesToApply = skipConfig ? null : incomingSlides
  if (slidesAreOrderedProxies && slidesToApply) {
    const storedCount = Number(slideCountRows[0]?.count ?? 0)
    if (storedCount === slidesToApply.length) slidesToApply = null
  }
  delete (configData as { slideImages?: string[] }).slideImages

  const prevProductById = new Map(existingProducts.map((p) => [p.id, p]))
  const prevManagerById = new Map(existingManagers.map((m) => [m.id, m]))
  const prevCategoryById = new Map(existingCategories.map((c) => [c.id, c]))

  // The client list index is not the stored sortOrder. Rewriting it marks every
  // work as changed, the save transaction times out, and the category/homepage
  // edits roll back with it.
  products = products.map((product) => {
    const prev = prevProductById.get(product.id)
    if (!prev || product.sortOrder === prev.sortOrder) return product
    return { ...product, sortOrder: prev.sortOrder }
  })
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

  let categoriesToCreate: CategoryRow[] = []
  let categoriesToUpdate: CategoryRow[] = []

  for (const c of normalizedCategories) {
    const prev = prevCategoryById.get(c.id)
    const imageIsProxy = !c.image || isProxyMediaUrl(c.image)
    const row = imageIsProxy ? { ...c, image: '' } : c
    if (!prev) {
      categoriesToCreate.push(row)
      continue
    }
    if (categoryContentEqual(prev, c)) continue
    categoriesToUpdate.push(imageIsProxy ? withoutCategoryImage(c) : c)
  }

  const productsToCreate: ProductRow[] = []
  const productsToUpdate: ProductRow[] = []
  const needsReindex: string[] = []

  for (const p of products) {
    const prev = prevProductById.get(p.id)
    if (!prev) {
      const created = rowForCreate(p)
      productsToCreate.push(created)
      if (isRealMediaUrl(created.image)) needsReindex.push(created.id)
      continue
    }
    if (productContentEqual(prev, p)) continue
    productsToUpdate.push(p)
    if (isRealMediaUrl(p.image)) needsReindex.push(p.id)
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
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(814201)`
      const liveCategories = await tx.portfolioCategory.findMany({
        select: { id: true, slug: true },
      })
      const reassigned = assignUniqueCategorySlugs(
        [...categoriesToCreate, ...categoriesToUpdate],
        liveCategories
      )
      const reassignedById = new Map(reassigned.map((category) => [category.id, category]))
      categoriesToCreate = categoriesToCreate.map(
        (category) => reassignedById.get(category.id) ?? category
      )
      categoriesToUpdate = categoriesToUpdate.map(
        (category) => reassignedById.get(category.id) ?? category
      )
      const liveSlugById = new Map(reassigned.map((category) => [category.id, category.slug]))
      for (const product of [...productsToCreate, ...productsToUpdate]) {
        const slug = product.categoryId ? liveSlugById.get(product.categoryId) : undefined
        if (slug) product.category = slug
      }

      if (!skipConfig) {
        const aboutRecord = (configData.about ?? {}) as { image?: string }
        const aboutImage = aboutRecord.image?.trim() ?? ''
        const keepStoredAboutImage =
          !aboutImage || aboutImage.startsWith('data:') || aboutImage.startsWith('/api/')
        const { about: _about, ...configWithoutAbout } = configData

        await tx.siteConfig.update({
          where: { id: 1 },
          data: {
            ...configWithoutAbout,
            floatLinks: configWithoutAbout.floatLinks as Prisma.InputJsonValue,
          },
        })

        await tx.$executeRaw`
          UPDATE "SiteConfig"
          SET about = jsonb_set(
            CAST(${JSON.stringify({ ...aboutRecord, image: keepStoredAboutImage ? '' : aboutImage })} AS jsonb),
            '{image}',
            CASE
              WHEN ${aboutImage} <> ''
                AND left(${aboutImage}, 5) <> 'data:'
                AND left(${aboutImage}, 5) <> '/api/'
              THEN to_jsonb(${aboutImage}::text)
              ELSE COALESCE(about::jsonb->'image', '""'::jsonb)
            END
          )
          WHERE id = 1
        `
        if (slidesToApply) {
          if (slidesToApply.length === 0) {
            await tx.$executeRaw`
              UPDATE "SiteConfig" SET "slideImages" = ARRAY[]::text[] WHERE id = 1
            `
          } else {
            await mergeSlidesWithoutReload(tx, slidesToApply)
          }
        }
      }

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
        await runInBatches(dedupeById(categoriesToCreate), WRITE_BATCH_SIZE, (c) =>
          tx.portfolioCategory.upsert({
            where: { id: c.id },
            create: c,
            update: categoryUpdateData(c),
          })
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
          tx.portfolioCategory.update({ where: { id: c.id }, data: categoryUpdateData(c) })
        )
      }

      if (productsToUpdate.length > 0) {
        await runInBatches(productsToUpdate, WRITE_BATCH_SIZE, async (p) => {
          const imageChanged = isRealMediaUrl(p.image)
          const writable = prismaProductWrite(p)
          await tx.product.update({
            where: { id: p.id },
            data: imageChanged
              ? {
                  ...writable,
                  imageHash: null,
                  imageVector: Prisma.DbNull,
                  indexedAt: null,
                }
              : writable,
          })
          if (galleryNeedsSqlMerge(p)) await mergeGalleryWithoutReload(tx, p)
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
