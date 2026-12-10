import { Prisma } from '@prisma/client'
import { prisma } from './db'
import { revalidatePublishedSite } from './revalidateSite'

export type DeleteProductsResult = {
  deleted: number
  ids: string[]
}

/** Remove works by id and close the number sequence in each affected category. */
export async function deleteProductsByIds(ids: string[]): Promise<DeleteProductsResult> {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))]
  if (unique.length === 0) return { deleted: 0, ids: [] }

  const existing = await prisma.product.findMany({
    where: { id: { in: unique } },
    select: { id: true, categoryId: true },
  })
  if (existing.length === 0) return { deleted: 0, ids: [] }

  const existingIds = existing.map((row) => row.id)
  const categoryIds = [...new Set(existing.map((row) => row.categoryId))]

  const deleted = await prisma.$transaction(async (tx) => {
    const result = await tx.product.deleteMany({ where: { id: { in: existingIds } } })
    for (const categoryId of categoryIds) {
      if (categoryId) {
        await tx.$executeRaw`
          UPDATE "Product" AS p
          SET
            "displayNumber" = r.n,
            "titleAr" = CASE
              WHEN p."titleAr" ~ '^عمل[[:space:]]*[0-9]+$' THEN 'عمل ' || r.n::text
              ELSE p."titleAr"
            END,
            "titleEn" = CASE
              WHEN p."titleEn" ~* '^Work[[:space:]]*[0-9]+$' THEN 'Work ' || r.n::text
              ELSE p."titleEn"
            END
          FROM (
            SELECT id, row_number() OVER (ORDER BY "displayNumber", id)::int AS n
            FROM "Product"
            WHERE "categoryId" = ${categoryId}
          ) AS r
          WHERE p.id = r.id
        `
      } else {
        await tx.$executeRaw`
          UPDATE "Product" AS p
          SET "displayNumber" = r.n
          FROM (
            SELECT id, row_number() OVER (ORDER BY "displayNumber", id)::int AS n
            FROM "Product"
            WHERE "categoryId" IS NULL
          ) AS r
          WHERE p.id = r.id
        `
      }
    }
    return result.count
  })

  if (deleted !== existingIds.length) {
    throw new Error('تعذر تأكيد حذف كل الأعمال المحددة من قاعدة البيانات')
  }

  await revalidatePublishedSite()
  return { deleted, ids: existingIds }
}

export function isDeleteProductsError(error: unknown): string {
  const err = error as { code?: string; message?: string }
  if (err?.code === 'P2003' || /foreign key/i.test(err?.message ?? '')) {
    return 'لا يمكن حذف هذا العمل لارتباطه ببيانات أخرى'
  }
  if (err?.code === 'P1001') return 'تعذر الاتصال بقاعدة البيانات'
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028') {
    return 'انتهت مهلة الحذف — أعد المحاولة'
  }
  return 'فشل حذف العمل من قاعدة البيانات'
}
