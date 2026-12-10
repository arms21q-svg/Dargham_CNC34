'use client'

import { useEffect, useState, type FormEvent } from 'react'
import {
  createAdminUser,
  deleteAdminUser,
  fetchAdminUsers,
  setAdminUserStatus,
  type AdminUserRecord,
} from '../../utils/adminUsersApi'

export default function AdminStaff() {
  const [users, setUsers] = useState<AdminUserRecord[]>([])
  const [nameAr, setNameAr] = useState('')
  const [email, setEmail] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    const result = await fetchAdminUsers()
    if (!result.ok) {
      setError(result.error || 'تعذر قراءة حسابات الموظفين')
      return
    }
    setUsers((result.users ?? []).filter((user) => user.role !== 'super'))
  }

  useEffect(() => {
    void load()
  }, [])

  const onCreate = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError('')
    setMessage('')
    const result = await createAdminUser({ email, nameAr })
    setBusy(false)
    if (!result.ok) {
      setError(result.error || 'تعذر إضافة الموظف')
      return
    }
    setNameAr('')
    setEmail('')
    setMessage(
      result.password
        ? `تمت الإضافة. كلمة المرور تُعرض مرة واحدة: ${result.password}`
        : result.message || 'تمت إضافة الموظف'
    )
    await load()
  }

  const onStatus = async (user: AdminUserRecord) => {
    const next = user.status === 'disabled' ? 'active' : 'disabled'
    setBusy(true)
    const result = await setAdminUserStatus(user.id, next)
    setBusy(false)
    if (!result.ok) {
      setError(result.error || 'تعذر تغيير حالة الحساب')
      return
    }
    await load()
  }

  const onDelete = async (user: AdminUserRecord) => {
    if (!window.confirm(`حذف حساب ${user.nameAr || user.email}؟`)) return
    setBusy(true)
    const result = await deleteAdminUser(user.id)
    setBusy(false)
    if (!result.ok) {
      setError(result.error || 'تعذر حذف الحساب')
      return
    }
    await load()
  }

  return (
    <section className="space-y-4 rounded-2xl border border-gray-200 bg-white p-5 dark:border-gray-700 dark:bg-gray-900">
      <div>
        <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">حسابات الموظفين</h2>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          إضافة حساب أو إيقافه أو حذفه من قاعدة البيانات
        </p>
      </div>

      <form onSubmit={(event) => void onCreate(event)} className="grid gap-3 sm:grid-cols-2">
        <input
          className="input-field"
          placeholder="اسم الموظف"
          value={nameAr}
          onChange={(event) => setNameAr(event.target.value)}
          required
        />
        <input
          className="input-field"
          type="email"
          placeholder="البريد"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          required
        />
        <button type="submit" disabled={busy} className="btn-primary sm:col-span-2 disabled:opacity-60">
          {busy ? 'جاري الحفظ...' : 'إضافة موظف'}
        </button>
      </form>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {message && <p className="text-sm text-emerald-700 dark:text-emerald-400">{message}</p>}

      <ul className="space-y-2">
        {users.length === 0 && <li className="text-sm text-gray-500">لا يوجد موظفون</li>}
        {users.map((user) => (
          <li
            key={user.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-gray-200 px-3 py-2 dark:border-gray-700"
          >
            <div>
              <p className="font-medium text-gray-800 dark:text-gray-100">{user.nameAr || user.email}</p>
              <p className="text-xs text-gray-500">
                {user.email}
                {user.username ? ` · ${user.username}` : ''}
                {user.status === 'disabled' ? ' · معطّل' : ''}
              </p>
            </div>
            <div className="flex gap-2">
              <button type="button" className="text-sm text-primary-600" disabled={busy} onClick={() => void onStatus(user)}>
                {user.status === 'disabled' ? 'تفعيل' : 'إيقاف'}
              </button>
              <button type="button" className="text-sm text-red-600" disabled={busy} onClick={() => void onDelete(user)}>
                حذف
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}
