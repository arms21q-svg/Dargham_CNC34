import { Prisma } from '@prisma/client'

/** Arabic message for the admin. Never returns a raw Prisma invocation. */
export function publicDbError(error: unknown): string {
  const err = error as { code?: string; meta?: { target?: unknown }; message?: string }
  const message = err?.message ?? (error instanceof Error ? error.message : '')
  const target = Array.isArray(err?.meta?.target) ? err.meta.target.map(String).join(' ') : ''

  if (err?.code === 'P2002' || /Unique constraint failed/i.test(message)) {
    if (target.includes('slug') || /\(`slug`\)/i.test(message)) {
      return 'هذا الرابط مستخدم لتصنيف آخر. غيّر الرابط أو أعد الحفظ ليُختار رابط فريد تلقائياً.'
    }
    if (target.includes('id') || /\(`id`\)/i.test(message)) {
      return 'أُرسل التصنيف مرتين. انتظر اكتمال الحفظ، ولا تضغط الزر مرة أخرى.'
    }
    return 'هذه القيمة مستخدمة مسبقاً. غيّر الاسم أو الرابط ثم أعد المحاولة.'
  }
  if (err?.code === 'P2003' || message.includes('Foreign key constraint')) {
    return 'تعذر حفظ العمل لأن تصنيفه غير موجود في قاعدة البيانات'
  }
  if (err?.code === 'P1001' || message.includes("Can't reach database server")) {
    return 'تعذر الاتصال بقاعدة البيانات — تحقق من الاتصال ثم أعد المحاولة'
  }
  if (err?.code === 'P2028') {
    return 'انتهت مهلة حفظ البيانات — أعد المحاولة'
  }
  if (err?.code === 'P2034') {
    return 'تعارض في قاعدة البيانات — أعد المحاولة'
  }
  if (message.includes('prepared statement') || message.includes('pgbouncer')) {
    return 'فشل الاتصال بقاعدة البيانات — أعد المحاولة'
  }
  if (/prisma|Invalid `/i.test(message)) {
    return 'تعذر حفظ التصنيف. تحقق من الاسم والرابط ثم أعد المحاولة.'
  }
  return message || 'فشل حفظ البيانات'
}

/** True when Postgres/Supabase is unreachable (local dev offline, network, paused project). */
export function isDatabaseConnectionError(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) return true
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P1001') {
    return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /Can't reach database server/i.test(msg) || /\bP1001\b/.test(msg)
}
