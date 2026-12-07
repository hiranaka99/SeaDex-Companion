import { useEffect, useState } from 'react'
import Icon from './Icons'

/** The viewports where the sign-in screen has room for its artwork; the stylesheet hides the gallery elsewhere. */
export const AUTH_GALLERY_MEDIA = '(min-width: 900px) and (min-width: 50rem)'
/** How long the gallery waits for live covers before it shows the bundled ones. */
const FALLBACK_GRACE_MS = 2500
const fallbackArtwork = [
  ['/auth-art/rezero.webp', '/auth-art/spy-family.webp', '/auth-art/horimiya.webp'],
  ['/auth-art/beastars.webp', '/auth-art/slime.webp', '/auth-art/tomo.webp'],
  ['/auth-art/horimiya.webp', '/auth-art/rezero.webp', '/auth-art/slime.webp'],
]

/** Trending AniList covers dealt into three columns, or nothing when AniList has too few to show. */
async function liveArtwork(signal: AbortSignal): Promise<string[][] | null> {
  const response = await fetch('/api/auth/artwork', { signal })
  if (!response.ok) return null
  const data = await response.json()
  if (!Array.isArray(data.covers)) return null
  const covers = data.covers
    .filter(
      (src: unknown): src is string =>
        typeof src === 'string' && src.startsWith('https://s4.anilist.co/file/anilistcdn/media/anime/cover/'),
    )
    .slice(0, 18)
  if (covers.length < 3) return null
  for (let i = covers.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[covers[i], covers[j]] = [covers[j], covers[i]]
  }
  return [0, 1, 2].map(column => {
    const items = covers.filter((_: string, index: number) => index % 3 === column)
    while (items.length < 3) items.push(...items)
    return items
  })
}

/** The scrolling cover wall beside the sign-in form. Bundled covers load only when live ones are unavailable or slow. */
export default function AuthGallery() {
  const [paused, setPaused] = useState(false)
  const [artwork, setArtwork] = useState<string[][] | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const showFallback = () => {
      if (!controller.signal.aborted) setArtwork(current => current ?? fallbackArtwork)
    }
    const grace = setTimeout(showFallback, FALLBACK_GRACE_MS)
    // Optional artwork never gates the form.
    liveArtwork(controller.signal).then(covers => {
      if (!covers) showFallback()
      else if (!controller.signal.aborted) setArtwork(covers)
    }, showFallback)
    return () => {
      clearTimeout(grace)
      controller.abort()
    }
  }, [])

  return (
    <aside className="auth-gallery" aria-label="Anime artwork">
      <div className="auth-art-wall" data-paused={paused} aria-hidden="true">
        {artwork?.map((column, index) => (
          <div className="auth-art-column" key={index}>
            <div className="auth-art-track">
              {[0, 1].map(copy => (
                <div className="auth-art-sequence" key={copy}>
                  {column.map((src, imageIndex) => (
                    <img
                      src={src}
                      alt=""
                      width="230"
                      height="345"
                      decoding="async"
                      key={src + imageIndex}
                      onError={event => {
                        const image = event.currentTarget
                        const fallback = fallbackArtwork[index][imageIndex % fallbackArtwork[index].length]
                        if (image.getAttribute('src') !== fallback) image.src = fallback
                      }}
                    />
                  ))}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
      <button
        className="auth-motion-toggle"
        type="button"
        onClick={() => setPaused(value => !value)}
        aria-pressed={paused}
        aria-label={paused ? 'Resume artwork animation' : 'Pause artwork animation'}
      >
        <Icon name={paused ? 'play' : 'pause'} size={16} />
        <span>{paused ? 'Resume artwork' : 'Pause artwork'}</span>
      </button>
    </aside>
  )
}
