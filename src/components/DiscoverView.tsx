import { useEffect, useState } from 'react';
import { Search, Download, Check } from 'lucide-react';
import type { AuthUser, DiscoveryItem } from '../types';
import { apiFetch } from '../lib/api';
import { Artwork } from './Artwork';

interface DiscoverViewProps {
  user: AuthUser;
  onSelectLibraryItem: (id: string) => void;
  onQueueDownload?: (item: DiscoveryItem) => Promise<void>;
}

export function DiscoverView({ user, onSelectLibraryItem, onQueueDownload }: DiscoverViewProps) {
  const [items, setItems] = useState<DiscoveryItem[]>([]);
  const [liveSource, setLiveSource] = useState('');
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [filter, setFilter] = useState<'all' | 'local' | 'external'>('all');
  const [queuedId, setQueuedId] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const [movieboxNote, setMovieboxNote] = useState('');

  useEffect(() => {
    let active = true;
    apiFetch<{ items: DiscoveryItem[]; liveSource: string; moviebox?: { connected: boolean; mode: string; message: string } }>('/api/discover')
      .then((res) => {
        if (!active) return;
        setItems(res.items);
        setLiveSource(res.liveSource);
        if (res.moviebox) {
          setMovieboxNote(res.moviebox.connected ? 'MovieBox-API live' : 'MovieBox-API auto-discovery ready');
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) {
      setLoading(true);
      try {
        const res = await apiFetch<{ items: DiscoveryItem[]; liveSource: string }>('/api/discover');
        setItems(res.items);
        setLiveSource(res.liveSource);
      } finally {
        setLoading(false);
      }
      return;
    }

    setSearching(true);
    try {
      const res = await apiFetch<{ results: DiscoveryItem[] }>(`/api/metadata/search?q=${encodeURIComponent(q)}`);
      setItems(res.results);
      setLiveSource('Live Provider Search');
    } catch {
      setNotice('Unable to query external metadata providers right now.');
    } finally {
      setSearching(false);
    }
  };

  const filtered = items.filter((item) => {
    if (filter === 'local') return item.inLibrary;
    if (filter === 'external') return !item.inLibrary;
    return true;
  });

  const handleQueue = async (item: DiscoveryItem) => {
    if (!onQueueDownload) return;
    setQueuedId(item.externalId);
    setNotice('');
    try {
      await onQueueDownload(item);
      setNotice(`Queued “${item.title}” in Admin → Downloads.`);
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : 'Unable to queue download');
    } finally {
      setQueuedId(null);
    }
  };

  return (
    <div className="max-w-[1360px] mx-auto px-6 md:px-10 pt-24 pb-24">
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 pb-8 border-b border-white/10">
        <div>
          <h1 className="font-display text-3xl sm:text-4xl font-semibold tracking-[-0.025em] text-[#f5f6f8]">
            Discover
          </h1>
          <p className="mt-2 text-[14px] text-[#98a0ae]">
            Automatic MovieBox-API, TVmaze, and local catalog discovery with zero manual setup.
            {liveSource ? ` Source: ${liveSource}.` : ''}
            {movieboxNote ? ` · ${movieboxNote}.` : ''}
          </p>
        </div>

        <form onSubmit={handleSearch} className="flex w-full md:w-auto items-center gap-2">
          <div className="relative flex-1 md:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-[#697282]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search TVmaze / TMDb…"
              className="w-full squircle-sm border border-white/12 bg-[#11131a] pl-9 pr-3.5 py-2 text-[13px] text-[#f5f6f8] placeholder:text-[#697282] focus:border-[#4f8df9] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={searching}
            className="squircle-sm bg-[#f5f6f8] px-4 py-2 text-[13px] font-semibold text-[#08090c] hover:bg-white transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            {searching ? 'Searching…' : 'Search'}
          </button>
        </form>
      </div>

      <div className="mt-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-1 rounded-lg bg-[#11131a] p-1 border border-white/8">
          {([
            ['all', 'All Results'],
            ['local', 'In Library'],
            ['external', 'External'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`px-3.5 py-1.5 text-[13px] font-medium rounded-md transition-colors whitespace-nowrap ${
                filter === key ? 'bg-white/12 text-[#f5f6f8]' : 'text-[#98a0ae] hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        {notice ? <p className="text-[13px] text-[#9ec2ff]">{notice}</p> : null}
      </div>

      {loading ? (
        <div className="mt-8 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-5">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="aspect-[3/4] squircle bg-[#11131a] animate-pulse" />
          ))}
        </div>
      ) : filtered.length === 0 ? (
        <div className="mt-16 text-center text-[14px] text-[#98a0ae]">
          No titles match this view. Try searching for a series or film above.
        </div>
      ) : (
        <div className="mt-8 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-x-5 gap-y-8">
          {filtered.map((item) => (
            <article key={item.externalId} className="flex flex-col">
              <button
                type="button"
                onClick={() => {
                  if (item.inLibrary && item.libraryItemId) {
                    onSelectLibraryItem(item.libraryItemId);
                  }
                }}
                className={`group relative block w-full squircle overflow-hidden bg-[#11131a] text-left ${
                  item.inLibrary ? 'cursor-pointer' : 'cursor-default'
                }`}
              >
                <Artwork
                  src={item.posterUrl}
                  alt={item.title}
                  title={item.title}
                  aspectClassName="aspect-[3/4]"
                />
              </button>

              <div className="mt-2.5 flex-1">
                <h3 className="truncate font-display text-[14px] font-medium text-[#f5f6f8]">
                  {item.title}
                </h3>
                <div className="mt-0.5 flex items-center gap-1.5 text-[12px] text-[#98a0ae] tabular-nums">
                  <span>{item.year || '—'}</span>
                  <span aria-hidden="true">·</span>
                  <span>{item.inLibrary ? 'In Library' : 'External'}</span>
                  {item.rating > 0 ? (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{item.rating.toFixed(1)}</span>
                    </>
                  ) : null}
                </div>
                <div className="mt-1 text-[11px] uppercase tracking-wider text-[#697282]">
                  {item.provider}
                </div>
              </div>

              {!item.inLibrary && user.role === 'Admin' && onQueueDownload ? (
                <button
                  type="button"
                  disabled={queuedId === item.externalId}
                  onClick={() => handleQueue(item)}
                  className="mt-2.5 inline-flex items-center justify-center gap-1.5 squircle-sm border border-white/12 bg-white/[0.04] px-3 py-1.5 text-[12px] font-medium text-[#f5f6f8] hover:bg-white/10 transition-colors disabled:opacity-50"
                >
                  {queuedId === item.externalId ? (
                    <>
                      <Check className="h-3.5 w-3.5" />
                      <span>Queued</span>
                    </>
                  ) : (
                    <>
                      <Download className="h-3.5 w-3.5" />
                      <span>Queue Download</span>
                    </>
                  )}
                </button>
              ) : null}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
