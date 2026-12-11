/** URL-safe slug. Keeps Arabic letters and Latin digits so names stay distinct. */
export function slugify(input: string): string {
  const base = input
    .trim()
    .toLowerCase()
    .normalize('NFC')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\u0600-\u06FFa-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')

  return base || 'category'
}

/** Next free slug. `ownSlug` stays available so editing a category does not rename it. */
export function uniqueSlug(base: string, taken: Set<string>, ownSlug?: string): string {
  const slug = slugify(base)
  const reserved = new Set(taken)
  if (ownSlug) reserved.delete(ownSlug)
  if (!reserved.has(slug)) return slug
  let n = 2
  while (reserved.has(`${slug}-${n}`)) n += 1
  return `${slug}-${n}`
}
