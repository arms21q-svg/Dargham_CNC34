import { fileFingerprint, fileToDataUrl, type ImageUploadOptions } from './imageFile'

export type ImageJobStatus = 'waiting' | 'uploading' | 'done' | 'failed' | 'duplicate'

export type ImageJob = {
  id: string
  name: string
  status: ImageJobStatus
  message: string
  dataUrl?: string
  fingerprint?: string
}

const STATUS_TEXT: Record<ImageJobStatus, string> = {
  waiting: 'بالانتظار',
  uploading: 'جاري الرفع',
  done: 'اكتملت',
  failed: 'فشلت',
  duplicate: 'مطابقة تماماً',
}

export function imageJobLabel(status: ImageJobStatus): string {
  return STATUS_TEXT[status]
}

type BatchOptions = {
  knownHashes: Set<string>
  /** When false, a file already chosen in this session is uploaded again. */
  rejectDuplicates?: boolean
  concurrency?: number
  isCancelled: () => boolean
  onUpdate: (job: ImageJob) => void
  encode?: ImageUploadOptions
}

/** Encode files in a small queue. Only a full-file SHA-256 match is treated as a duplicate. */
export async function runImageBatch(files: File[], options: BatchOptions): Promise<ImageJob[]> {
  const jobs: ImageJob[] = files.map((file) => ({
    id: crypto.randomUUID(),
    name: file.name || 'صورة',
    status: 'waiting',
    message: 'بالانتظار',
  }))
  for (const job of jobs) options.onUpdate(job)

  let cursor = 0
  const workers = Array.from({ length: Math.min(options.concurrency ?? 3, files.length) }, async () => {
    while (cursor < files.length) {
      const index = cursor
      cursor += 1
      const file = files[index]!
      const job = jobs[index]!
      if (options.isCancelled()) {
        job.status = 'failed'
        job.message = 'تم إلغاء الرفع'
        options.onUpdate({ ...job })
        continue
      }
      job.status = 'uploading'
      job.message = 'جاري التحقق من الملف'
      options.onUpdate({ ...job })
      try {
        if (options.rejectDuplicates !== false) {
          const fingerprint = await fileFingerprint(file)
          if (options.knownHashes.has(fingerprint)) {
            job.status = 'duplicate'
            job.fingerprint = fingerprint
            job.message = `الملف «${job.name}» مطابق تماماً لملف سبق اختياره، ولم يُرفع مرة ثانية`
            options.onUpdate({ ...job })
            continue
          }
          options.knownHashes.add(fingerprint)
          job.fingerprint = fingerprint
        }
        job.message = 'جاري معالجة الصورة'
        options.onUpdate({ ...job })
        const dataUrl = await fileToDataUrl(file, options.encode ?? { maxSide: 1200, quality: 0.82 })
        job.status = 'done'
        job.dataUrl = dataUrl
        job.message = 'اكتملت'
        options.onUpdate({ ...job })
      } catch (error) {
        if (job.fingerprint) options.knownHashes.delete(job.fingerprint)
        job.status = 'failed'
        job.message = error instanceof Error ? error.message : 'تعذر معالجة الصورة'
        options.onUpdate({ ...job })
      }
    }
  })

  await Promise.all(workers)
  return jobs
}
