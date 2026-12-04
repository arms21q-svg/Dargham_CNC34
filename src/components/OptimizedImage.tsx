'use client'

import { useMemo, useState, type ImgHTMLAttributes } from 'react'
import { autoImageAlt } from '../lib/seo'
import { apiUrl } from '../utils/apiBase'
import { isRemoteHttpUrl } from '../utils/images'

interface OptimizedImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'srcSet' | 'src'> {
  src: string
  alt: string
  width?: number
  height?: number
  sizes?: string
  priority?: boolean
  widths?: number[]
}

function resolveImageSrc(src: string): string {
  if (src.startsWith('/api/')) return apiUrl(src)
  return src
}

function MissingImage({ className }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="الصورة غير متوفرة"
      className={`flex h-full min-h-16 w-full items-center justify-center bg-gray-100 px-3 text-center text-xs text-gray-500 dark:bg-gray-800 dark:text-gray-400 ${className ?? ''}`}
    >
      الصورة غير متوفرة
    </span>
  )
}

export function SafeImg({ src, alt, className, ...rest }: ImgHTMLAttributes<HTMLImageElement>) {
  const [failed, setFailed] = useState(false)
  if (!src || failed) return <MissingImage className={className} />
  return (
    <img
      src={src}
      alt={alt}
      className={className}
      {...rest}
      onError={() => setFailed(true)}
    />
  )
}

/** Shows the stored image, or a visible placeholder when the file is missing. */
export default function OptimizedImage({
  src,
  alt,
  width = 800,
  height,
  sizes: _sizes,
  priority = false,
  widths: _widths,
  className,
  ...rest
}: OptimizedImageProps) {
  const resolvedSrc = useMemo(() => resolveImageSrc(src), [src])
  const safeAlt = useMemo(() => autoImageAlt(resolvedSrc, alt), [resolvedSrc, alt])
  const aspectHeight = height ?? Math.round(width * 0.75)

  return (
    <SafeImg
      src={resolvedSrc}
      alt={safeAlt}
      className={className}
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      fetchPriority={priority ? 'high' : 'auto'}
      referrerPolicy={isRemoteHttpUrl(resolvedSrc) ? 'no-referrer' : undefined}
      width={width}
      height={aspectHeight}
      {...rest}
    />
  )
}
