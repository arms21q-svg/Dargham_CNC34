import { prisma } from './db'
import { attachmentColumnsExist } from './attachmentSchema'
import { toPublicProductImage } from './mediaUrls'

/** Fields needed to render the product detail page (no vectors / hashes). */
const PRODUCT_DETAIL_SELECT_BASE = {
  id: true,
  titleAr: true,
  titleEn: true,
  descriptionAr: true,
  descriptionEn: true,
  image: true,
  images: true,
  materialsAr: true,
  materialsEn: true,
  dimensionsAr: true,
  dimensionsEn: true,
  category: true,
  categoryId: true,
  displayNumber: true,
  featured: true,
  published: true,
  colors: true,
} as const

const PRODUCT_DETAIL_ATTACHMENT_SELECT = {
  attachmentName: true,
  attachmentMime: true,
  attachmentSize: true,
} as const

export const PRODUCT_DETAIL_SELECT = {
  ...PRODUCT_DETAIL_SELECT_BASE,
  ...PRODUCT_DETAIL_ATTACHMENT_SELECT,
} as const

/** Compact card fields for related / list thumbnails. */
export const PRODUCT_CARD_SELECT = {
  id: true,
  titleAr: true,
  titleEn: true,
  descriptionAr: true,
  descriptionEn: true,
  image: true,
  images: true,
  materialsAr: true,
  materialsEn: true,
  dimensionsAr: true,
  dimensionsEn: true,
  category: true,
  categoryId: true,
  displayNumber: true,
  featured: true,
  published: true,
  colors: true,
} as const

export type ProductDetailRow = {
  id: string
  titleAr: string
  titleEn: string
  descriptionAr: string
  descriptionEn: string
  image: string
  images: string[]
  materialsAr: string
  materialsEn: string
  dimensionsAr: string
  dimensionsEn: string
  category: string
  categoryId: string | null
  displayNumber: number
  featured: boolean
  published: boolean
  colors: string[]
  attachmentName?: string
  attachmentMime?: string
  attachmentSize?: number
}

async function fetchProductById(id: string): Promise<ProductDetailRow | null> {
  const withAttachments = await attachmentColumnsExist()
  const select = withAttachments
    ? { ...PRODUCT_DETAIL_SELECT_BASE, ...PRODUCT_DETAIL_ATTACHMENT_SELECT }
    : PRODUCT_DETAIL_SELECT_BASE

  const row = await prisma.product.findUnique({
    where: { id },
    select,
  })
  if (!row || row.published === false) return null
  return {
    ...row,
    image: toPublicProductImage(id, row.image, 0),
    images: (row.images ?? []).map((url, index) => toPublicProductImage(id, url, index)),
  }
}

/**
 * Single indexed PK lookup + cross-request cache (no AI / no catalog scan).
 */
export async function getProductById(id: string): Promise<ProductDetailRow | null> {
  if (!id || process.env.NEXT_PHASE === 'phase-production-build') return null

  try {
    return await fetchProductById(id)
  } catch (error) {
    console.error('[product-detail]', error instanceof Error ? error.name : 'Error')
    return null
  }
}

/**
 * Related works — lightweight, indexed by category. Call after detail is painted.
 */
export async function getRelatedProducts(
  id: string,
  category: string,
  limit = 3
): Promise<ProductDetailRow[]> {
  if (!id || !category || process.env.NEXT_PHASE === 'phase-production-build') return []

  try {
    const rows = await prisma.product.findMany({
      where: { category, id: { not: id }, published: true },
      select: PRODUCT_CARD_SELECT,
      orderBy: [{ featured: 'desc' }, { sortOrder: 'asc' }],
      take: limit,
    })
    return rows.map((row) => ({
      ...row,
      image: toPublicProductImage(row.id, row.image, 0),
      images: (row.images ?? []).map((url, index) => toPublicProductImage(row.id, url, index)),
    }))
  } catch (error) {
    console.error('[product-related]', error instanceof Error ? error.name : 'Error')
    return []
  }
}
