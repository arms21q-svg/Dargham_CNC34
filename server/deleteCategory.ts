import { Prisma } from '@prisma/client'
import { prisma } from './db'
import { revalidatePublishedSite } from './revalidateSite'

export class CategoryDeleteError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'CategoryDeleteError'
  }
}

/** Delete one category row after the database confirms it has no works. */
export async function deleteCategoryById(id: string, slug?: string): Promise<{ deleted: number; id: string }> {
  const categoryId = id.trim()
  const categorySlug = slug?.trim() ?? ''
  if (!categoryId && !categorySlug) return { deleted: 0, id: '' }

  const deletedId = await prisma.$transaction(async (tx) => {
    const byId = categoryId
      ? await tx.portfolioCategory.findUnique({ where: { id: categoryId }, select: { id: true } })
      : null
    const bySlug =
      !byId && categorySlug
        ? await tx.portfolioCategory.findUnique({ where: { slug: categorySlug }, select: { id: true } })
        : null
    const existing = byId ?? bySlug
    if (!existing) return ''

    const works = await tx.product.count({ where: { categoryId: existing.id } })
    if (works > 0) {
      throw new CategoryDeleteError('احذف جميع الأعمال داخل التصنيف أولاً', 409)
    }

    const result = await tx.portfolioCategory.deleteMany({ where: { id: existing.id } })
    if (result.count !== 1) {
      throw new CategoryDeleteError('تعذر تأكيد حذف التصنيف من قاعدة البيانات', 500)
    }
    return existing.id
  })

  if (!deletedId) return { deleted: 0, id: categoryId }
  await revalidatePublishedSite()
  return { deleted: 1, id: deletedId }
}

export function categoryDeleteMessage(error: unknown): { message: string; status: number } {
  if (error instanceof CategoryDeleteError) {
    return { message: error.message, status: error.status }
  }
  const err = error as { code?: string; message?: string }
  if (err?.code === 'P2003' || /foreign key/i.test(err?.message ?? '')) {
    return { message: 'احذف جميع الأعمال داخل التصنيف أولاً', status: 409 }
  }
  if (err?.code === 'P1001') {
    return { message: 'تعذر الاتصال بقاعدة البيانات', status: 500 }
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028') {
    return { message: 'انتهت مهلة الحذف — أعد المحاولة', status: 500 }
  }
  return { message: 'فشل حذف التصنيف من قاعدة البيانات', status: 500 }
}
