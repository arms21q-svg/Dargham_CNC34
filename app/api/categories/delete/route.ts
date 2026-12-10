import { NextRequest, NextResponse } from 'next/server'
import { categoryDeleteMessage, deleteCategoryById } from '@server/deleteCategory'
import { clientIp, rateLimit, rateLimitResponse } from '@server/rateLimit'
import { verifyBearerHeader } from '@server/vercelAuth'

export const runtime = 'nodejs'
export const maxDuration = 30

export async function POST(req: NextRequest) {
  const limited = rateLimit(`delete-category:${clientIp(req)}`, 30, 60_000)
  if (!limited.ok) return rateLimitResponse(limited.retryAfter)

  const auth = verifyBearerHeader(req.headers.get('authorization'))
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'غير مصرح أو انتهت الجلسة' }, { status: 401 })
  }

  const body = (await req.json().catch(() => null)) as { id?: unknown; slug?: unknown } | null
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  const slug = typeof body?.slug === 'string' ? body.slug.trim() : ''
  if (!id && !slug) {
    return NextResponse.json({ ok: false, error: 'حدد التصنيف المطلوب حذفه' }, { status: 400 })
  }

  try {
    const result = await deleteCategoryById(id, slug)
    if (result.deleted === 0) {
      return NextResponse.json(
        { ok: false, error: 'التصنيف غير موجود في قاعدة البيانات أو حُذف مسبقاً', deleted: 0 },
        { status: 404 }
      )
    }
    return NextResponse.json({
      ok: true,
      deleted: result.deleted,
      id: result.id,
      message: 'تم حذف التصنيف من قاعدة البيانات',
    })
  } catch (error) {
    const mapped = categoryDeleteMessage(error)
    console.error('[categories/delete]', error instanceof Error ? error.name : 'Error')
    return NextResponse.json({ ok: false, error: mapped.message }, { status: mapped.status })
  }
}
