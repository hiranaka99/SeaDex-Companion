export default function ArtBackdrop({ image }: { image: string | null | undefined }) {
  if (!image) return null
  return (
    <span className="art-backdrop" aria-hidden="true">
      <img
        src={image}
        alt=""
        loading="lazy"
        fetchPriority="low"
        decoding="async"
        onError={event => {
          event.currentTarget.hidden = true
        }}
      />
    </span>
  )
}
