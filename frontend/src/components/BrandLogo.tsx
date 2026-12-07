import type { ImgHTMLAttributes } from 'react'
import amenzb from '../assets/brands/amenzb.png'
import animetosho from '../assets/brands/animetosho.png'
import discord from '../assets/brands/discord.svg'
import prowlarr from '../assets/brands/prowlarr.svg'
import qbittorrent from '../assets/brands/qbittorrent.svg'
import radarr from '../assets/brands/radarr.svg'
import sabnzbd from '../assets/brands/sabnzbd.svg'
import sonarr from '../assets/brands/sonarr.svg'

// The bundler gives each file a content-hashed name, so browsers keep it until the artwork changes.
const sources = { sonarr, radarr, prowlarr, qbittorrent, sabnzbd, animetosho, amenzb, discord }

export type BrandName = keyof typeof sources

interface Props extends Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt' | 'width' | 'height'> {
  name: BrandName
  size?: number
  /** Seat the mark on a light tile so dark artwork (Radarr, AnimeTosho) stays legible on dark surfaces. */
  tile?: boolean
}

// Service names and link labels carry the accessible text; brand artwork is decorative.
export default function BrandLogo({ name, size = 20, tile = false, ...props }: Props) {
  const image = (
    <img
      className={
        tile
          ? 'shrink-0 rounded-sm object-contain'
          : name === 'radarr'
            ? 'shrink-0 rounded-sm bg-white object-contain'
            : name === 'amenzb'
              ? 'shrink-0 rounded-md object-contain'
              : 'shrink-0 object-contain'
      }
      {...props}
      style={{ ...props.style, width: size, height: size }}
      src={sources[name]}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
    />
  )
  if (!tile) return image
  const edge = size + 10
  return (
    <span
      aria-hidden="true"
      className="inline-grid shrink-0 place-items-center rounded-lg bg-ink"
      style={{ width: edge, height: edge }}
    >
      {image}
    </span>
  )
}
