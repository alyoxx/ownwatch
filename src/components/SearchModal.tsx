import { useEffect, useRef, useState } from 'react';
import { Search, X, ArrowRight } from 'lucide-react';
import type { MediaItem } from '../types';
import { apiFetch } from '../lib/api';
import { Artwork } from './Artwork';

interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  onSelect: (id: string) => void;
}

export function SearchModal({ open, onClose, onSelect }: SearchModalProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MediaItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setResults([]);
    setActiveIndex(0);
    const t = setTimeout(() => inputRef.current?.focus(), 40);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults([]);
      setLoading(false);
      return;
    }

    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const data = await apiFetch<{ results: MediaItem[] }>(`/api/search?q=${encodeURIComponent(trimmed)}`);
        setResults(data.results);
        setActiveIndex(0);
      } catch {
        setResults([]);
      } finally {
        setLoading(false);
      }
    }, 140);

    return () => clearTimeout(timer);
  }, [query, open]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown' && results.length > 0) {
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % results.length);
    } else if (e.key === 'ArrowUp' && results.length > 0) {
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + results.length) % results.length);
    } else if (e.key === 'Enter' && results[activeIndex]) {
      e.preventDefault();
      onSelect(results[activeIndex].id);
      onClose();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/65 pt-[12vh] px-4 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Search library"
    >
      <div
        className="glass-surface w-full max-w-2xl squircle-lg border border-white/12 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-3 border-b border-white/10 px-5 py-4">
          <Search className="h-5 w-5 text-[#98a0ae] shrink-0" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search movies, series, directors, or genres…"
            className="w-full bg-transparent text-[15px] text-[#f5f6f8] placeholder:text-[#697282] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-[#98a0ae] hover:bg-white/10 hover:text-white transition-colors shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[56vh] overflow-y-auto p-2">
          {!query.trim() ? (
            <div className="px-4 py-10 text-center text-[13px] text-[#98a0ae]">
              Instant full-text search across titles, synopses, genres, and directors.
            </div>
          ) : loading ? (
            <div className="px-4 py-10 text-center text-[13px] text-[#98a0ae]">Searching…</div>
          ) : results.length === 0 ? (
            <div className="px-4 py-10 text-center text-[13px] text-[#98a0ae]">
              No local titles matched “{query}”. Try Discover to search TVmaze or TMDb.
            </div>
          ) : (
            <ul className="space-y-1">
              {results.map((item, idx) => (
                <li key={item.id}>
                  <button
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      onSelect(item.id);
                      onClose();
                    }}
                    className={`flex w-full items-center gap-4 squircle px-3 py-2.5 text-left transition-colors ${
                      idx === activeIndex ? 'bg-white/10' : 'hover:bg-white/5'
                    }`}
                  >
                    <Artwork
                      src={item.posterUrl}
                      alt={item.title}
                      accentColor={item.accentColor}
                      aspectClassName="h-14 w-10"
                      className="rounded-md shrink-0"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-display text-[14px] font-medium text-[#f5f6f8]">
                        {item.title}
                      </div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#98a0ae] tabular-nums">
                        <span>{item.year || '—'}</span>
                        <span aria-hidden="true">·</span>
                        <span className="capitalize">{item.type}</span>
                        {item.director ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="truncate">{item.director}</span>
                          </>
                        ) : null}
                      </div>
                    </div>
                    <ArrowRight className="h-4 w-4 text-[#697282] shrink-0" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-white/10 px-5 py-2.5 text-[11px] text-[#697282]">
          <span>Use ↑↓ to navigate · Enter to open · Esc to close</span>
          <span className="font-mono">FTS5</span>
        </div>
      </div>
    </div>
  );
}
