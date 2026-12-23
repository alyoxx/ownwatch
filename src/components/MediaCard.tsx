import { Play } from 'lucide-react';
import type { MediaItem } from '../types';
import { Artwork } from './Artwork';

interface MediaCardProps {
  item: MediaItem;
  onSelect: (id: string) => void;
  onPlay?: (item: MediaItem) => void;
  showProgress?: boolean;
  landscape?: boolean;
}

export function MediaCard({ item, onSelect, onPlay, showProgress = false, landscape = false }: MediaCardProps) {
  const pct =
    item.progress && item.progress.durationSec > 0
      ? Math.min(100, Math.round((item.progress.positionSec / item.progress.durationSec) * 100))
      : 0;

  return (
    <article
      className={`group flex flex-col shrink-0 ${
        landscape ? 'w-[280px] sm:w-[320px]' : 'w-[172px] sm:w-[196px] lg:w-[208px]'
      }`}
    >
      <button
        type="button"
        onClick={() => onSelect(item.id)}
        className="relative block w-full text-left squircle overflow-hidden bg-[#11131a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#4f8df9] transition-transform duration-200 ease-apple group-hover:scale-[1.02]"
      >
        <Artwork
          src={landscape ? item.backdropUrl || item.posterUrl : item.posterUrl}
          alt={item.title}
          title={item.title}
          accentColor={item.accentColor}
          aspectClassName={landscape ? 'aspect-[16/9]' : 'aspect-[3/4]'}
        />

        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent opacity-0 transition-opacity duration-200 group-hover:opacity-100" />

        {onPlay ? (
          <span
            onClick={(e) => {
              e.stopPropagation();
              onPlay(item);
            }}
            role="button"
            tabIndex={0}
            aria-label={`Play ${item.title}`}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.stopPropagation();
                onPlay(item);
              }
            }}
            className="glass-control absolute bottom-3 right-3 flex h-10 w-10 items-center justify-center rounded-full border border-white/15 text-white opacity-0 translate-y-1 transition-all duration-200 ease-apple group-hover:opacity-100 group-hover:translate-y-0 hover:bg-white hover:text-[#08090c]"
          >
            <Play className="h-4 w-4 fill-current ml-0.5" />
          </span>
        ) : null}

        {showProgress && pct > 0 ? (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-white/20">
            <div
              className="h-full bg-[#f5f6f8] transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>
        ) : null}
      </button>

      <div className="mt-2.5 px-0.5">
        <h3 className="truncate font-display text-[14px] font-medium text-[#f5f6f8]">
          {item.title}
        </h3>
        <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#98a0ae] tabular-nums">
          <span>{item.year > 0 ? item.year : '—'}</span>
          <span aria-hidden="true">·</span>
          <span className="capitalize">{item.type}</span>
          {item.rating > 0 ? (
            <>
              <span aria-hidden="true">·</span>
              <span>{item.rating.toFixed(1)}</span>
            </>
          ) : null}
        </div>
      </div>
    </article>
  );
}
