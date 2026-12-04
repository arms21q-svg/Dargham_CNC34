import { Prisma } from '@prisma/client'
import { cache } from 'react'
import type { Prisma as PrismaTypes } from '@prisma/client'
import { prisma } from './db'
import { attachmentColumnsExist } from './attachmentSchema'
import { isDatabaseConnectionError } from './dbErrors'
import type { SiteData } from '@/types/siteData'
import { createDefaultCategories, LEGACY_CATEGORY_SLUG } from '@/data/defaultCategories'
import type { ProductMapperInput } from './mappers'

const ATTACHMENT_META_SELECT = {
  attachmentName: true,
  attachmentMime: true,
  attachmentSize: true,
} satisfies PrismaTypes.ProductSelect

/** Full public catalog — used by /api/site-data for visitors. */
const PUBLIC_PRODUCT_SELECT_BASE = {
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
} satisfies PrismaTypes.ProductSelect

/** Minimal SSR bootstrap — no attachment fields (layout must load before migration). */
const BOOTSTRAP_PRODUCT_SELECT = {
  id: true,
  titleAr: true,
  titleEn: true,
  descriptionAr: true,
  descriptionEn: true,
  category: true,
  categoryId: true,
  displayNumber: true,
  featured: true,
  published: true,
  sortOrder: true,
} satisfies PrismaTypes.ProductSelect

/** Admin / full sync — all scalar fields except vectors. */
const ADMIN_PRODUCT_SELECT_BASE = {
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
} satisfies PrismaTypes.ProductSelect

type FetchOptions = {
  /** Published products only */
  publicCatalog?: boolean
  /** Layout bootstrap — smallest payload (under Next.js 2MB data cache limit) */
  bootstrap?: boolean
  /** API responses: do not read base64 image columns (they exceed the platform limit). */
  omitMediaBlobs?: boolean
}

type LegacyProductRow = {
  id: string
  titleAr: string
  titleEn: string
  descriptionAr: string
  descriptionEn: string
  category: string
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
}

function isMissingCategoriesSchema(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const metaStr = JSON.stringify(error.meta ?? {})
    if (error.code === 'P2021') {
      return /PortfolioCategory/i.test(metaStr)
    }
    if (error.code === 'P2022') {
      return /categoryId|displayNumber/i.test(metaStr)
    }
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /PortfolioCategory/i.test(msg) && /does not exist/i.test(msg)
}

function mapLegacyProducts(rows: LegacyProductRow[], bootstrap: boolean): ProductMapperInput[] {
  const categories = createDefaultCategories()
  const slugToId = new Map(categories.map((c) => [c.slug, c.id]))
  const defaultCategoryId = categories[0]?.id ?? null
  const counters = new Map<string, number>()

  return rows.map((row) => {
    const slug = LEGACY_CATEGORY_SLUG[row.category] ?? categories[0]?.slug ?? 'decor'
    const categoryId = slugToId.get(slug) ?? defaultCategoryId
    const next = categoryId ? (counters.get(categoryId) ?? 0) + 1 : 0
    if (categoryId) counters.set(categoryId, next)

    const base: ProductMapperInput = {
      id: row.id,
      titleAr: row.titleAr,
      titleEn: row.titleEn,
      category: row.category,
      categoryId,
      displayNumber: next,
      image: row.image,
      featured: row.featured,
      published: row.published,
      sortOrder: row.sortOrder,
    }

    if (bootstrap) {
      return {
        ...base,
        descriptionAr: row.descriptionAr,
        descriptionEn: row.descriptionEn,
      }
    }

    return {
      ...base,
      descriptionAr: row.descriptionAr,
      descriptionEn: row.descriptionEn,
      images: row.images,
      materialsAr: row.materialsAr,
      materialsEn: row.materialsEn,
      dimensionsAr: row.dimensionsAr,
      dimensionsEn: row.dimensionsEn,
      colors: row.colors,
    }
  })
}

async function fetchLegacyProducts(publicCatalog: boolean, bootstrap: boolean): Promise<LegacyProductRow[]> {
  const publishedFilter = publicCatalog ? Prisma.sql`WHERE published = true` : Prisma.empty

  if (bootstrap) {
    return prisma.$queryRaw<LegacyProductRow[]>`
      SELECT
        id, "titleAr", "titleEn", "descriptionAr", "descriptionEn", category, image,
        ARRAY[]::text[] as images,
        '' as "materialsAr", '' as "materialsEn", '' as "dimensionsAr", '' as "dimensionsEn",
        featured, published, ARRAY[]::text[] as colors, "sortOrder"
      FROM "Product"
      ${publishedFilter}
      ORDER BY "sortOrder" ASC
    `
  }

  return prisma.$queryRaw<LegacyProductRow[]>`
    SELECT
      id, "titleAr", "titleEn", "descriptionAr", "descriptionEn", category, image, images,
      "materialsAr", "materialsEn", "dimensionsAr", "dimensionsEn",
      featured, published, colors, "sortOrder"
    FROM "Product"
    ${publishedFilter}
    ORDER BY "sortOrder" ASC
  `
}

async function fetchSiteDataLegacy(options?: FetchOptions): Promise<SiteData | null> {
  const publicCatalog = options?.publicCatalog ?? false
  const bootstrap = options?.bootstrap ?? false

  try {
    const [config, products, managers] = await Promise.all([
      prisma.siteConfig.findUnique({ where: { id: 1 } }),
      fetchLegacyProducts(publicCatalog, bootstrap),
      bootstrap ? Promise.resolve([]) : prisma.manager.findMany({ orderBy: { sortOrder: 'asc' } }),
    ])

    if (!config) return null

    console.warn(
      '[site-data] categories schema missing in DB — legacy fallback active. Run: npm run db:migrate-categories'
    )

    const { toSiteData } = await import('./mappers')
    return toSiteData(config, mapLegacyProducts(products, bootstrap), managers, [])
  } catch (error) {
    if (isDatabaseConnectionError(error)) {
      console.warn('[site-data] database unavailable — skipping legacy fallback')
      return null
    }
    throw error
  }
}

type LightMediaRow = { id: string; image: string; images: string[] }

/** Short URLs only. Base64 stays in Postgres and is served by /api/.../image. */
async function fetchProductMedia(publishedOnly: boolean): Promise<LightMediaRow[]> {
  if (publishedOnly) {
    return prisma.$queryRaw<LightMediaRow[]>`
      SELECT p.id,
        CASE
          WHEN p.image IS NULL OR btrim(p.image) = '' THEN ''
          WHEN left(p.image, 4) = 'http' AND char_length(p.image) < 2000 THEN p.image
          ELSE '/api/products/' || p.id || '/image'
        END AS image,
        COALESCE(
          (
            SELECT array_agg(
              CASE
                WHEN u IS NULL OR btrim(u) = '' THEN ''
                WHEN left(u, 4) = 'http' AND char_length(u) < 2000 THEN u
                ELSE '/api/products/' || p.id || '/image?i=' || (ord - 1)::text
              END
              ORDER BY ord
            )
            FROM unnest(p.images) WITH ORDINALITY AS t(u, ord)
          ),
          ARRAY[]::text[]
        ) AS images
      FROM "Product" p
      WHERE p.published = true
    `
  }

  return prisma.$queryRaw<LightMediaRow[]>`
    SELECT p.id,
      CASE
        WHEN p.image IS NULL OR btrim(p.image) = '' THEN ''
        WHEN left(p.image, 4) = 'http' AND char_length(p.image) < 2000 THEN p.image
        ELSE '/api/products/' || p.id || '/image'
      END AS image,
      COALESCE(
        (
          SELECT array_agg(
            CASE
              WHEN u IS NULL OR btrim(u) = '' THEN ''
              WHEN left(u, 4) = 'http' AND char_length(u) < 2000 THEN u
              ELSE '/api/products/' || p.id || '/image?i=' || (ord - 1)::text
            END
            ORDER BY ord
          )
          FROM unnest(p.images) WITH ORDINALITY AS t(u, ord)
        ),
        ARRAY[]::text[]
      ) AS images
    FROM "Product" p
  `
}

async function fetchProducts(options: FetchOptions): Promise<ProductMapperInput[]> {
  const publicCatalog = options.publicCatalog ?? false
  const bootstrap = options.bootstrap ?? false
  const withAttachments = bootstrap ? false : await attachmentColumnsExist()
  const where = publicCatalog || bootstrap ? { published: true as const } : undefined
  const select = bootstrap
    ? BOOTSTRAP_PRODUCT_SELECT
    : publicCatalog
      ? withAttachments
        ? { ...PUBLIC_PRODUCT_SELECT_BASE, ...ATTACHMENT_META_SELECT }
        : PUBLIC_PRODUCT_SELECT_BASE
      : withAttachments
        ? { ...ADMIN_PRODUCT_SELECT_BASE, ...ATTACHMENT_META_SELECT }
        : ADMIN_PRODUCT_SELECT_BASE

  const rows = await prisma.product.findMany({
    where,
    orderBy: { sortOrder: 'asc' },
    select,
  })

  return rows.map((row) => ({
    ...row,
    image: '',
    images: [] as string[],
  }))
}

async function fetchSiteDataRaw(options?: FetchOptions): Promise<SiteData | null> {
  const bootstrap = options?.bootstrap ?? false
  const publishedOnly = options?.publicCatalog ?? false

  try {
    const [config, managers, categories, products, productMedia, categoryMedia, presentation] =
      await Promise.all([
      prisma.siteConfig.findUnique({
        where: { id: 1 },
        select: {
          id: true,
          version: true,
          heroTitleAr: true,
          heroTitleEn: true,
          heroSubtitleAr: true,
          heroSubtitleEn: true,
          heroDescAr: true,
          heroDescEn: true,
          whatsapp: true,
          facebook: true,
          mapsUrl: true,
          addressAr: true,
          addressEn: true,
          whatsappMsgAr: true,
          whatsappMsgEn: true,
          floatLinks: true,
          aiEnabled: true,
          aiWelcomeAr: true,
          aiWelcomeEn: true,
          adminEmail: true,
          adminPasswordHash: true,
          updatedAt: true,
        },
      }),
      bootstrap ? Promise.resolve([]) : prisma.manager.findMany({ orderBy: { sortOrder: 'asc' } }),
      prisma.portfolioCategory.findMany({
        orderBy: { sortOrder: 'asc' },
        select: {
          id: true,
          slug: true,
          titleAr: true,
          titleEn: true,
          descriptionAr: true,
          descriptionEn: true,
          enabled: true,
          sortOrder: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      fetchProducts(options ?? {}),
      fetchProductMedia(publishedOnly),
      prisma.$queryRaw<Array<{ id: string; image: string }>>`
        SELECT id,
          CASE
            WHEN image IS NULL OR btrim(image) = '' THEN ''
            WHEN left(image, 4) = 'http' AND char_length(image) < 2000 THEN image
            ELSE '/api/categories/' || id || '/image'
          END AS image
        FROM "PortfolioCategory"
      `,
      prisma.$queryRaw<Array<{ slides: string[]; about: unknown }>>`
        SELECT
          COALESCE(
            (
              SELECT array_agg(
                CASE
                  WHEN u IS NULL OR btrim(u) = '' THEN ''
                  WHEN left(u, 4) = 'http' AND char_length(u) < 2000 THEN u
                  ELSE '/api/site/slides/' || (ord - 1)::text || '/image'
                END
                ORDER BY ord
              )
              FROM unnest("slideImages") WITH ORDINALITY AS t(u, ord)
            ),
            ARRAY[]::text[]
          ) AS slides,
          CASE
            WHEN left(COALESCE(about::jsonb->>'image', ''), 5) = 'data:'
              OR char_length(COALESCE(about::jsonb->>'image', '')) > 2000
            THEN jsonb_set(about::jsonb, '{image}', '""'::jsonb)
            ELSE about::jsonb
          END AS about
        FROM "SiteConfig"
        WHERE id = 1
      `,
    ])

    if (!config) return null

    const mediaById = new Map(productMedia.map((row) => [row.id, row]))
    const categoryImageById = new Map(categoryMedia.map((row) => [row.id, row.image]))
    const presentationRow = presentation[0]
    const { toSiteData } = await import('./mappers')
    const data = toSiteData(
      {
        ...config,
        slideImages: (presentationRow?.slides ?? []).filter(Boolean),
        about: presentationRow?.about ?? {},
      },
      products.map((product) => {
        const media = mediaById.get(product.id)
        const images = (media?.images ?? []).filter(Boolean)
        return {
          ...product,
          image: media?.image || images[0] || '',
          images,
        }
      }),
      managers,
      categories.map((category) => ({
        ...category,
        image: categoryImageById.get(category.id) ?? '',
      }))
    )

    return {
      ...data,
      products: data.products.map((product) => ({
        ...product,
        attachment: product.attachment?.name?.trim()
          ? {
              ...product.attachment,
              data: product.attachment.data?.startsWith('http')
                ? product.attachment.data
                : `/api/products/${encodeURIComponent(product.id)}/attachment`,
            }
          : product.attachment,
      })),
    }
  } catch (error) {
    if (isMissingCategoriesSchema(error)) {
      return fetchSiteDataLegacy(options)
    }
    if (isDatabaseConnectionError(error)) {
      console.warn('[site-data] database unavailable — using client defaults until connection restores')
      return null
    }
    throw error
  }
}

/** Bypass any cache — read directly from DB (e.g. right after publish). */
export async function fetchSiteDataFresh(options?: FetchOptions): Promise<SiteData | null> {
  return fetchSiteDataRaw(options)
}

/** Full site payload for admin API — per-request dedupe only (payload may exceed 2MB data cache). */
export const getCachedSiteData = cache(async (): Promise<SiteData | null> => {
  if (process.env.NEXT_PHASE === 'phase-production-build') return null
  return fetchSiteDataRaw()
})

/** Minimal SSR bootstrap — per-request dedupe; avoids unstable_cache 2MB limit. */
export const getCachedPublicSiteData = cache(async (): Promise<SiteData | null> => {
  if (process.env.NEXT_PHASE === 'phase-production-build') return null
  return fetchSiteDataRaw({ publicCatalog: true, bootstrap: true })
})

/** Full public catalog for /api/site-data GET (non-admin). */
export const getCachedPublicCatalogData = cache(async (): Promise<SiteData | null> => {
  if (process.env.NEXT_PHASE === 'phase-production-build') return null
  return fetchSiteDataRaw({ publicCatalog: true })
})
