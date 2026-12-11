'use client'

import { useRef, useState } from 'react'
import { SafeImg } from '../OptimizedImage'
import { imageJobLabel, runImageBatch, type ImageJob } from '../../utils/imageBatch'
import UploadProgressBar from './UploadProgressBar'

const MAX_FILES = 50

interface GalleryPickerProps {
  images: string[]
  primary: string
  onChange: (images: string[], primary: string) => void
  /** Homepage slider: new files replace the current slides instead of being added beside them. */
  canReplace?: boolean
}

export default function GalleryPicker({ images, primary, onChange, canReplace = false }: GalleryPickerProps) {
  const fileRef = useRef<HTMLInputElement>(null)
  const replaceRef = useRef<HTMLInputElement>(null)
  const cancelRef = useRef(false)
  const hashesRef = useRef(new Set<string>())
  const failedFilesRef = useRef(new Map<string, File>())
  const [jobs, setJobs] = useState<ImageJob[]>([])
  const [error, setError] = useState('')
  const [info, setInfo] = useState('')
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [dragIndex, setDragIndex] = useState<number | null>(null)

  const gallery = images.length > 0 ? images : primary ? [primary] : []
  const atLimit = gallery.length >= MAX_FILES

  const commit = (nextImages: string[], nextPrimary?: string) => {
    const clean = nextImages.filter(Boolean)
    const cover =
      nextPrimary && clean.includes(nextPrimary)
        ? nextPrimary
        : clean.includes(primary)
          ? primary
          : clean[0] || ''
    onChange(clean, cover)
  }

  const reorder = (from: number, to: number) => {
    if (from === to || from < 0 || to < 0 || from >= gallery.length || to >= gallery.length) return
    const next = [...gallery]
    const [item] = next.splice(from, 1)
    next.splice(to, 0, item)
    commit(next)
  }

  const readFiles = async (files: FileList | File[] | null, mode: 'add' | 'replace') => {
    const selected = Array.from(files ?? [])
    if (!selected.length) return
    if (mode === 'replace') {
      const confirmed = window.confirm(
        'استبدال السلايدر يحذف الصور الحالية ويضع الصور الجديدة مكانها. هل تريد المتابعة؟'
      )
      if (!confirmed) {
        if (replaceRef.current) replaceRef.current.value = ''
        return
      }
    }
    setLoading(true)
    setError('')
    setInfo('')
    cancelRef.current = false
    const remaining = mode === 'replace' ? MAX_FILES : MAX_FILES - gallery.length
    if (remaining <= 0) {
      setError(`الحد الأقصى ${MAX_FILES} صورة`)
      setLoading(false)
      return
    }

    const list = selected.slice(0, remaining)
    if (selected.length > list.length) {
      setInfo(`تم أخذ أول ${list.length} صورة من ${selected.length}. الحد ${MAX_FILES} صورة.`)
    }
    setJobs([])
    setProgress({ done: 0, total: list.length })
    const known = mode === 'replace' ? new Set<string>() : hashesRef.current
    const finished = new Set<string>()

    try {
      const result = await runImageBatch(list, {
        knownHashes: known,
        rejectDuplicates: false,
        concurrency: 3,
        isCancelled: () => cancelRef.current,
        encode: { maxSide: 1200, quality: 0.82 },
        onUpdate: (job) => {
          setJobs((prev) => {
            const index = prev.findIndex((item) => item.id === job.id)
            if (index < 0) return [...prev, job]
            return prev.map((item) => (item.id === job.id ? job : item))
          })
          if (
            (job.status === 'done' || job.status === 'failed' || job.status === 'duplicate') &&
            !finished.has(job.id)
          ) {
            finished.add(job.id)
            setProgress({ done: finished.size, total: list.length })
          }
        },
      })
      hashesRef.current = known
      result.forEach((job, index) => {
        if (job.status === 'failed') failedFilesRef.current.set(job.id, list[index]!)
      })
      const added = result.flatMap((job) => (job.status === 'done' && job.dataUrl ? [job.dataUrl] : []))
      const duplicates = result.filter((job) => job.status === 'duplicate')
      const failed = result.filter((job) => job.status === 'failed')
      if (added.length === 0) {
        setError(failed[0]?.message || duplicates[0]?.message || 'لم تُضف أي صورة')
        return
      }
      commit(mode === 'replace' ? added : [...gallery, ...added], mode === 'replace' ? added[0] : undefined)
      const notes = [
        duplicates.length > 0 ? duplicates[0]!.message : '',
        failed.length > 0 ? failed[0]!.message : '',
      ].filter(Boolean)
      if (notes.length > 0) setInfo(notes.join(' — '))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'تعذر رفع الصور')
    } finally {
      setLoading(false)
      setProgress(null)
      if (fileRef.current) fileRef.current.value = ''
      if (replaceRef.current) replaceRef.current.value = ''
    }
  }

  return (
    <div
      className="space-y-3"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        if (!loading) void readFiles(event.dataTransfer.files, 'add')
      }}
    >
      <label className="form-label">
        {canReplace ? `صور السلايدر (${gallery.length}/${MAX_FILES})` : `صور العمل (${gallery.length}/${MAX_FILES}) — رفع من الجهاز فقط`}
      </label>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={loading || atLimit}
            className="rounded-xl bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-60"
          >
            {loading ? 'جاري الرفع...' : 'إضافة صور'}
          </button>
          {canReplace && (
            <button
              type="button"
              onClick={() => replaceRef.current?.click()}
              disabled={loading}
              className="rounded-xl border border-primary-600 px-4 py-2 text-sm font-medium text-primary-700 hover:bg-primary-50 disabled:opacity-60 dark:text-primary-300 dark:hover:bg-primary-950"
            >
              استبدال السلايدر
            </button>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            multiple
            className="hidden"
            onChange={(e) => void readFiles(e.target.files, 'add')}
          />
          {canReplace && (
            <input
              ref={replaceRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              multiple
              className="hidden"
              onChange={(e) => void readFiles(e.target.files, 'replace')}
            />
          )}
          {loading && (
            <button
              type="button"
              onClick={() => {
                cancelRef.current = true
              }}
              className="rounded-xl border border-gray-300 px-4 py-2 text-sm text-gray-700 dark:border-gray-600 dark:text-gray-200"
            >
              إلغاء الرفع
            </button>
          )}
        </div>
        {progress && <UploadProgressBar done={progress.done} total={progress.total} />}
      </div>

      {info && <p className="text-sm text-amber-600 dark:text-amber-400">{info}</p>}
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {jobs.length > 0 && (
        <ul className="max-h-36 space-y-1 overflow-y-auto text-xs text-gray-600 dark:text-gray-300">
          {jobs.map((job) => (
            <li key={job.id} className="flex items-center justify-between gap-2">
              <span className="truncate">{job.name}</span>
              <span className="shrink-0">
                {imageJobLabel(job.status)}
                {job.status === 'failed' || job.status === 'duplicate' ? ` — ${job.message}` : ''}
              </span>
              {job.status === 'failed' && (
                <button
                  type="button"
                  className="shrink-0 text-primary-700 dark:text-primary-300"
                  onClick={() => {
                    const file = failedFilesRef.current.get(job.id)
                    if (!file) return
                    failedFilesRef.current.delete(job.id)
                    setJobs((prev) => prev.filter((item) => item.id !== job.id))
                    void readFiles([file], 'add')
                  }}
                >
                  إعادة
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {gallery.length > 0 && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
          {gallery.map((src, index) => {
            const isPrimary = src === primary
            return (
              <div
                key={`${index}-${src.slice(0, 48)}`}
                draggable
                onDragStart={() => setDragIndex(index)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => {
                  if (dragIndex != null) reorder(dragIndex, index)
                  setDragIndex(null)
                }}
                onDragEnd={() => setDragIndex(null)}
                className={`relative cursor-grab overflow-hidden rounded-xl border active:cursor-grabbing ${
                  isPrimary
                    ? 'border-primary-500 ring-2 ring-primary-200 dark:ring-primary-800'
                    : 'border-gray-200 dark:border-gray-700'
                } ${dragIndex === index ? 'opacity-60' : ''}`}
              >
                <SafeImg src={src} alt="" className="aspect-square w-full object-contain bg-gray-100 dark:bg-gray-900" loading="lazy" />
                <div className="absolute inset-x-0 bottom-0 flex gap-1 bg-black/55 p-1.5">
                  <button
                    type="button"
                    onClick={() => commit(gallery, src)}
                    className="flex-1 rounded-lg bg-white/90 px-1 py-1 text-[10px] font-semibold text-gray-900"
                  >
                    {isPrimary ? 'رئيسية' : 'تعيين رئيسية'}
                  </button>
                  <button
                    type="button"
                    onClick={() => commit(gallery.filter((_, imageIndex) => imageIndex !== index))}
                    className="rounded-lg bg-red-500/90 px-2 py-1 text-[10px] font-semibold text-white"
                  >
                    حذف
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
      {gallery.length > 1 && (
        <p className="text-xs text-gray-500 dark:text-gray-400">اسحب الصور لإعادة ترتيبها</p>
      )}
    </div>
  )
}
