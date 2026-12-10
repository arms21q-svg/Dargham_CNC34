import { NextRequest, NextResponse } from 'next/server'
import { deleteProductsByIds, isDeleteProductsError } from '@server/deleteProducts'
import { clientIp, rateLimit, rateLimitResponse } from '@server/rateLimit'
import { verifyBearerHeader } from '@server/vercelAuth'

export const runtime = 'nodejs'
export const maxDuration = 30

export async function POST(req: NextRequest) {
  const limited = rateLimit(`delete-products:${clientIp(req)}`, 30, 60_000)
  if (!limited.ok) return rateLimitResponse(limited.retryAfter)

  const auth = verifyBearerHeader(req.headers.get('authorization'))
  if (!auth) {
    return NextResponse.json({ ok: false, error: 'غير مصرح أو انتهت الجلسة' }, { status: 401 })
  }

  const body = (await req.json().catch(() => null)) as { ids?: unknown } | null
  const ids = Array.isArray(body?.ids) ? body.ids.filter((id): id is string => typeof id === 'string') : []
  if (ids.length === 0 || ids.length > 100) {
    return NextResponse.json({ ok: false, error: 'حدد عملاً واحداً على الأقل للحذف' }, { status: 400 })
  }

  try {
    const result = await deleteProductsByIds(ids)
    if (result.deleted === 0) {
      return NextResponse.json(
        { ok: false, error: 'العمل غير موجود في قاعدة البيانات أو حُذف مسبقاً' },
        { status: 404 }
      )
    }
    return NextResponse.json({
      ok: true,
      deleted: result.deleted,
      ids: result.ids,
      message: result.deleted === 1 ? 'تم حذف العمل من قاعدة البيانات' : `تم حذف ${result.deleted} أعمال من قاعدة البيانات`,
    })
  } catch (error) {
    console.error('[products/delete]', error instanceof Error ? error.name : 'Error')
    return NextResponse.json({ ok: false, error: isDeleteProductsError(error) }, { status: 500 })
  }
}
