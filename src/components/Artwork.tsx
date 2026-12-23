import { useState } from 'react';
import { Film } from 'lucide-react';

interface ArtworkProps {
  src: string;
  alt: string;
  title?: string;
  accentColor?: string;
  className?: string;
  aspectClassName?: string;
  priority?: boolean;
}

/**
 * Renders high-fidelity media artwork with a smooth BlurHash-inspired tone backdrop
 * and guaranteed CSS/SVG fallback so no broken image frame ever appears.
 */
export function Artwork({
  src,
  alt,
  title,
  accentColor = '#151c29',
  className = '',
  aspectClassName = 'aspect-[3/4]',
  priority = false,
}: ArtworkProps) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(!src);

  return (
    <div
      className={`relative overflow-hidden ${aspectClassName} ${className}`}
      style={{
        background: `radial-gradient(120% 90% at 20% 15%, ${accentColor}, #0d1016 70%)`,
      }}
    >
      {!failed && src ? (
        <img
          src={src}
          alt={alt}
          referrerPolicy="no-referrer"
          loading={priority ? 'eager' : 'lazy'}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className={`h-full w-full object-cover transition-all duration-500 ease-apple ${
            loaded ? 'opacity-100 scale-100' : 'opacity-0 scale-[1.03]'
          }`}
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 p-5 text-center">
          <Film className="h-7 w-7 text-white/35" strokeWidth={1.5} />
          {title ? (
            <span className="font-display text-sm font-medium text-white/75 line-clamp-2">{title}</span>
          ) : null}
        </div>
      )}
    </div>
  );
}
