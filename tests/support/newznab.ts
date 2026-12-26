import type { SourceFile } from '../../server/source-files.js'

export interface Posted {
  subject: string
  segments: number[]
}

const escapeXml = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function nzb(files: Posted[]) {
  const body = files
    .map((file, index) => {
      const segments = file.segments
        .map((bytes, part) => `<segment bytes="${bytes}" number="${part + 1}">${index}.${part}@test</segment>`)
        .join('')
      return `<file poster="p@test" date="1700000000" subject="${escapeXml(file.subject)}"><groups><group>alt.binaries.test</group></groups><segments>${segments}</segments></file>`
    })
    .join('')
  return new TextEncoder().encode(`<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">${body}</nzb>`)
}

/** How much larger a posted file is than the file itself. */
export const OVERHEAD = 1.031

export function segments(length: number, ratio = OVERHEAD): number[] {
  const total = Math.round(length * ratio)
  const part = Math.floor(total / 3)
  return [part, part, total - 2 * part]
}

export const stated = (file: SourceFile): Posted => ({
  subject: `"${file.name}" yEnc (1/3) ${file.length}`,
  segments: segments(file.length),
})
export const named = (file: SourceFile): Posted => ({
  subject: `"${file.name}" yEnc (1/3)`,
  segments: segments(file.length),
})
export const obfuscated = (file: SourceFile, index: number): Posted => ({
  subject: `"${((index + 1) * 0x9e3779b1).toString(16)}" yEnc (1/3)`,
  segments: segments(file.length),
})

export const proxyUrl = (indexerId: number, apikey: string, link: string, file: string) =>
  `http://localhost:9696/${indexerId}/download?${new URLSearchParams({ apikey, link, file })}`

export interface FeedItem {
  title: string
  guid: string
  url: string
  comments?: string
  bytes?: number
  files?: number
}

export function newznabFeed(posts: FeedItem[]): Response {
  const attr = (name: string, value: number | undefined) =>
    value === undefined ? '' : `<newznab:attr name="${name}" value="${value}" />`
  const items = posts.map(post => {
    const url = escapeXml(post.url)
    return [
      `<item><title>${escapeXml(post.title)}</title><guid>${escapeXml(post.guid)}</guid>`,
      post.comments ? `<comments>${escapeXml(post.comments)}</comments>` : '',
      `<pubDate>Tue, 24 Nov 2026 18:03:11 +0100</pubDate><link>${url}</link>`,
      `<enclosure url="${url}" type="application/x-nzb" />`,
      attr('size', post.bytes),
      attr('files', post.files),
      '</item>',
    ].join('')
  })
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel><title>Prowlarr</title>${items.join('')}</channel></rss>`,
    { headers: { 'content-type': 'application/rss+xml' } },
  )
}
