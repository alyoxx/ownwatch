import { useCallback, useEffect, useState } from 'react';
import { Play, Search, Info } from 'lucide-react';
import type { AuthUser, DiscoveryItem, Episode, MediaDetail, MediaItem } from './types';
import { apiFetch, formatDuration, getAuthToken, setAuthToken } from './lib/api';
import { Artwork } from './components/Artwork';
import { MediaCard } from './components/MediaCard';
import { SearchModal } from './components/SearchModal';
import { MediaDetailView } from './components/MediaDetailView';
import { CinemaPlayer } from './components/CinemaPlayer';
import { DiscoverView } from './components/DiscoverView';
import { AdminConsole } from './components/AdminConsole';
import { SetupAuthView } from './components/SetupAuthView';

type ActiveRoute = 'home' | 'movies' | 'series' | 'discover' | 'admin';

interface HomePayload {
  hero: MediaItem | null;
  shelves: {
    continueWatching: MediaItem[];
    recentlyAdded: MediaItem[];
    mostWatched: MediaItem[];
    topRated: MediaItem[];
  };
}

export default function App() {
  const [booting, setBooting] = useState(true);
  const [setupRequired, setSetupRequired] = useState(false);
  const [serverName, setServerName] = useState('OwnWatch');
  const [user, setUser] = useState<AuthUser | null>(null);

  const [route, setRoute] = useState<ActiveRoute>('home');
  const [home, setHome] = useState<HomePayload | null>(null);
  const [libraryItems, setLibraryItems] = useState<MediaItem[]>([]);
  const [genreFilter, setGenreFilter] = useState('All');
  const [sortBy, setSortBy] = useState<'recent' | 'rating' | 'year' | 'title'>('recent');

  const [selectedDetail, setSelectedDetail] = useState<MediaDetail | null>(null);
  const [playing, setPlaying] = useState<{ media: MediaDetail; episode: Episode | null } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [wsEvent, setWsEvent] = useState<{ type: string; payload: Record<string, unknown>; ts: string } | null>(null);

  // Initial session & setup check
  useEffect(() => {
    apiFetch<{
      setupRequired: boolean;
      serverName: string;
      authenticated: boolean;
      user: AuthUser | null;
      token?: string;
    }>('/api/status')
      .then((res) => {
        setSetupRequired(res.setupRequired);
        setServerName(res.serverName || 'OwnWatch');
        if (res.token) setAuthToken(res.token);
        if (res.authenticated && res.user) setUser(res.user);
      })
      .catch(() => {})
      .finally(() => setBooting(false));
  }, []);

  // Scroll listener for translucent header surface shift
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  // Global Cmd/Ctrl + K instant FTS5 search shortcut
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (user) setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [user]);

  // WebSocket live event stream
  useEffect(() => {
    if (!user) return;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getAuthToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws${qs}`);

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data) as { type: string; payload: Record<string, unknown>; ts: string };
        setWsEvent(msg);
        if (msg.type === 'session:revoked') {
          setAuthToken(null);
          setUser(null);
        }
      } catch {}
    };

    return () => {
      ws.close();
    };
  }, [user]);

  const loadHome = useCallback(async () => {
    const data = await apiFetch<HomePayload>('/api/home');
    setHome(data);
  }, []);

  const loadLibrary = useCallback(async (typeFilter: 'movie' | 'series') => {
    const q = new URLSearchParams({ sort: sortBy });
    if (typeFilter === 'movie') q.set('type', 'movie');
    if (genreFilter !== 'All') q.set('genre', genreFilter);
    const items = await apiFetch<MediaItem[]>(`/api/media?${q.toString()}`);
    if (typeFilter === 'series') {
      setLibraryItems(items.filter((i) => i.type === 'series' || i.type === 'anime'));
    } else {
      setLibraryItems(items);
    }
  }, [sortBy, genreFilter]);

  useEffect(() => {
    if (!user) return;
    loadHome().catch(() => {});
  }, [user, loadHome]);

  useEffect(() => {
    if (!user) return;
    if (route === 'movies') loadLibrary('movie').catch(() => {});
    if (route === 'series') loadLibrary('series').catch(() => {});
  }, [user, route, loadLibrary]);

  const openDetail = useCallback(async (id: string) => {
    const detail = await apiFetch<MediaDetail>(`/api/media/${encodeURIComponent(id)}`);
    setSelectedDetail(detail);
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const quickPlay = useCallback(async (item: MediaItem) => {
    const detail = await apiFetch<MediaDetail>(`/api/media/${encodeURIComponent(item.id)}`);
    const ep = detail.episodes.find((e) => e.id === detail.progress?.episodeId) || detail.episodes[0] || null;
    setSelectedDetail(detail);
    setPlaying({ media: detail, episode: ep });
  }, []);

  const handleQueueFromDiscover = async (item: DiscoveryItem) => {
    await apiFetch('/api/admin/downloads', {
      method: 'POST',
      body: JSON.stringify({
        title: item.title,
        year: item.year,
        mediaType: item.type,
        seasonNumber: item.type === 'movie' ? null : 1,
        episodeNumber: item.type === 'movie' ? null : 1,
        quality: '1080p',
        provider: item.provider,
      }),
    });
  };

  const handleSignOut = async () => {
    await apiFetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setAuthToken(null);
    setUser(null);
    setSelectedDetail(null);
    setPlaying(null);
    setRoute('home');
  };

  if (booting) {
    return <div className="min-h-screen bg-[#08090c]" />;
  }

  if (!user) {
    return (
      <SetupAuthView
        mode={setupRequired ? 'setup' : 'login'}
        serverName={serverName}
        onAuthenticated={(authed) => {
          setSetupRequired(false);
          setUser(authed);
        }}
      />
    );
  }

  const nextEpisodeForPlayer = (() => {
    if (!playing || !playing.episode) return undefined;
    const idx = playing.media.episodes.findIndex((e) => e.id === playing.episode?.id);
    if (idx === -1 || idx + 1 >= playing.media.episodes.length) return undefined;
    const next = playing.media.episodes[idx + 1];
    return () => setPlaying({ media: playing.media, episode: next });
  })();

  const availableGenres = Array.from(
    new Set(libraryItems.flatMap((i) => i.genres))
  ).sort();

  const hero = home?.hero || null;

  return (
    <div className="ambient-backdrop min-h-screen bg-[#08090c] text-[#f5f6f8]">
      {/* Top Bar — Strict 3-Zone Apple TV Contract */}
      <header
        className={`fixed inset-x-0 top-0 z-40 transition-colors duration-200 ${
          scrolled || selectedDetail || route !== 'home'
            ? 'glass-surface border-b border-white/10'
            : 'bg-gradient-to-b from-black/75 to-transparent'
        }`}
      >
        <div className="max-w-[1440px] mx-auto flex h-16 items-center justify-between gap-8 px-6 md:px-10">
          {/* Zone 1: Brand Wordmark */}
          <button
            type="button"
            onClick={() => {
              setSelectedDetail(null);
              setRoute('home');
              window.scrollTo({ top: 0, behavior: 'smooth' });
            }}
            className="font-display text-[17px] font-semibold tracking-[-0.02em] text-[#f5f6f8] whitespace-nowrap shrink-0"
          >
            {serverName}
          </button>

          {/* Zone 2: Concise Single-Line Navigation */}
          <nav className="hidden md:flex items-center gap-7 text-[14px] font-medium">
            {([
              ['home', 'Home'],
              ['movies', 'Movies'],
              ['series', 'Series'],
              ['discover', 'Discover'],
              ...(user.role === 'Admin' ? ([['admin', 'Admin']] as const) : []),
            ] as const).map(([key, label]) => {
              const active = !selectedDetail && route === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setSelectedDetail(null);
                    setRoute(key);
                    setGenreFilter('All');
                  }}
                  className={`transition-colors whitespace-nowrap shrink-0 ${
                    active ? 'text-[#f5f6f8]' : 'text-[#98a0ae] hover:text-[#f5f6f8]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: Primary Search Action */}
          <div className="flex items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className="glass-control inline-flex items-center gap-2 squircle-sm border border-white/12 px-3.5 py-2 text-[13px] font-medium text-[#f5f6f8] hover:bg-white/12 transition-colors whitespace-nowrap shrink-0"
            >
              <Search className="h-3.5 w-3.5 text-[#c7cdd8]" />
              <span>Search</span>
              <span className="hidden sm:inline font-mono text-[11px] text-[#98a0ae]">⌘K</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main>
        {selectedDetail ? (
          <MediaDetailView
            media={selectedDetail}
            user={user}
            onBack={() => {
              setSelectedDetail(null);
              loadHome().catch(() => {});
            }}
            onPlay={(episode) => setPlaying({ media: selectedDetail, episode })}
            onRefresh={() => openDetail(selectedDetail.id)}
          />
        ) : route === 'home' ? (
          <>
            {/* Apple TV-Style Full-Bleed Hero */}
            {hero ? (
              <section className="relative w-full min-h-[78vh] flex items-end overflow-hidden">
                <div className="absolute inset-0">
                  <Artwork
                    src={hero.backdropUrl || hero.posterUrl}
                    alt={hero.title}
                    accentColor={hero.accentColor}
                    aspectClassName="h-full w-full"
                    priority
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#08090c] via-[#08090c]/45 to-[#08090c]/25" />
                  <div className="absolute inset-0 bg-gradient-to-r from-[#08090c]/90 via-[#08090c]/35 to-transparent" />
                </div>

                <div className="relative z-10 w-full max-w-[1440px] mx-auto px-6 md:px-10 pt-28 pb-16">
                  <div className="max-w-xl">
                    <h1 className="font-display text-[clamp(2.5rem,5vw,4.25rem)] font-semibold leading-[1.04] tracking-[-0.03em] text-[#f5f6f8]">
                      {hero.title}
                    </h1>
                    <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[#d2d7e0] tabular-nums">
                      <span>{hero.year}</span>
                      <span aria-hidden="true">·</span>
                      <span>{hero.genres[0] || hero.type}</span>
                      {hero.runtimeSec > 0 ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{formatDuration(hero.runtimeSec)}</span>
                        </>
                      ) : null}
                      {hero.rating > 0 ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{hero.rating.toFixed(1)}</span>
                        </>
                      ) : null}
                    </div>
                    <p className="mt-4 text-[15px] leading-[1.6] text-[#c7cdd8]/90 line-clamp-3">
                      {hero.overview}
                    </p>

                    <div className="mt-7 flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => quickPlay(hero)}
                        className="inline-flex items-center gap-2.5 squircle-sm bg-[#f5f6f8] px-6 py-3 text-[14px] font-semibold text-[#08090c] hover:bg-white transition-colors whitespace-nowrap shrink-0"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        <span>{hero.progress && !hero.progress.completed ? 'Resume' : 'Play'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openDetail(hero.id)}
                        className="glass-control inline-flex items-center gap-2 squircle-sm border border-white/14 px-5 py-3 text-[14px] font-medium text-[#f5f6f8] hover:bg-white/12 transition-colors whitespace-nowrap shrink-0"
                      >
                        <Info className="h-4 w-4" />
                        <span>Details</span>
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            ) : null}

            {/* Horizontal Shelves */}
            <div className="max-w-[1440px] mx-auto px-6 md:px-10 space-y-12 pb-24 mt-2">
              {home?.shelves.continueWatching.length ? (
                <Shelf title="Continue Watching">
                  {home.shelves.continueWatching.map((item) => (
                    <MediaCard
                      key={item.id}
                      item={item}
                      onSelect={openDetail}
                      onPlay={quickPlay}
                      showProgress
                      landscape
                    />
                  ))}
                </Shelf>
              ) : null}

              {home?.shelves.recentlyAdded.length ? (
                <Shelf title="Recently Added">
                  {home.shelves.recentlyAdded.map((item) => (
                    <MediaCard key={item.id} item={item} onSelect={openDetail} onPlay={quickPlay} />
                  ))}
                </Shelf>
              ) : null}

              {home?.shelves.topRated.length ? (
                <Shelf title="Top Rated">
                  {home.shelves.topRated.map((item) => (
                    <MediaCard key={item.id} item={item} onSelect={openDetail} onPlay={quickPlay} />
                  ))}
                </Shelf>
              ) : null}

              {home?.shelves.mostWatched.length ? (
                <Shelf title="Most Watched">
                  {home.shelves.mostWatched.map((item) => (
                    <MediaCard key={item.id} item={item} onSelect={openDetail} onPlay={quickPlay} />
                  ))}
                </Shelf>
              ) : null}
            </div>
          </>
        ) : route === 'movies' || route === 'series' ? (
          <div className="max-w-[1360px] mx-auto px-6 md:px-10 pt-24 pb-24">
            <div className="flex flex-wrap items-end justify-between gap-6 pb-7 border-b border-white/10">
              <div>
                <h1 className="font-display text-3xl sm:text-4xl font-semibold tracking-[-0.025em] text-[#f5f6f8]">
                  {route === 'movies' ? 'Movies' : 'Series & Anime'}
                </h1>
                <p className="mt-1.5 text-[14px] text-[#98a0ae] tabular-nums">
                  {libraryItems.length} {libraryItems.length === 1 ? 'title' : 'titles'} ready for Direct Play
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <select
                  value={genreFilter}
                  aria-label="Filter by genre"
                  onChange={(e) => setGenreFilter(e.target.value)}
                  className="squircle-sm border border-white/12 bg-[#11131a] px-3.5 py-2 text-[13px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                >
                  <option value="All">All Genres</option>
                  {availableGenres.map((g) => (
                    <option key={g} value={g}>{g}</option>
                  ))}
                </select>
                <select
                  value={sortBy}
                  aria-label="Sort library"
                  onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
                  className="squircle-sm border border-white/12 bg-[#11131a] px-3.5 py-2 text-[13px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                >
                  <option value="recent">Recently Added</option>
                  <option value="rating">Highest Rated</option>
                  <option value="year">Release Year</option>
                  <option value="title">Title A–Z</option>
                </select>
              </div>
            </div>

            {libraryItems.length === 0 ? (
              <div className="py-20 text-center text-[14px] text-[#98a0ae]">
                No matching titles in this library yet.
              </div>
            ) : (
              <div className="mt-8 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-x-5 gap-y-8">
                {libraryItems.map((item) => (
                  <MediaCard
                    key={item.id}
                    item={item}
                    onSelect={openDetail}
                    onPlay={quickPlay}
                    showProgress
                  />
                ))}
              </div>
            )}
          </div>
        ) : route === 'discover' ? (
          <DiscoverView
            user={user}
            onSelectLibraryItem={openDetail}
            onQueueDownload={user.role === 'Admin' ? handleQueueFromDiscover : undefined}
          />
        ) : route === 'admin' && user.role === 'Admin' ? (
          <AdminConsole
            user={user}
            wsEvent={wsEvent}
            onSignOut={handleSignOut}
            onLibraryChanged={() => loadHome().catch(() => {})}
          />
        ) : null}
      </main>

      {/* Quiet Mobile Bottom Navigation */}
      <nav className="md:hidden fixed inset-x-0 bottom-0 z-30 glass-surface border-t border-white/10 flex items-center justify-around px-2 py-2.5 text-[11px] font-medium">
        {([
          ['home', 'Home'],
          ['movies', 'Movies'],
          ['series', 'Series'],
          ['discover', 'Discover'],
          ...(user.role === 'Admin' ? ([['admin', 'Admin']] as const) : []),
        ] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => {
              setSelectedDetail(null);
              setRoute(key);
            }}
            className={`px-2 py-1 transition-colors ${
              !selectedDetail && route === key ? 'text-[#f5f6f8]' : 'text-[#98a0ae]'
            }`}
          >
            {label}
          </button>
        ))}
      </nav>

      {/* Overlays */}
      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelect={openDetail}
      />

      {playing ? (
        <CinemaPlayer
          media={playing.media}
          episode={playing.episode}
          onClose={() => {
            setPlaying(null);
            loadHome().catch(() => {});
            if (selectedDetail) openDetail(selectedDetail.id).catch(() => {});
          }}
          onNextEpisode={nextEpisodeForPlayer}
          onProgressSaved={() => loadHome().catch(() => {})}
        />
      ) : null}
    </div>
  );
}

function Shelf({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="font-display text-[21px] font-semibold tracking-[-0.015em] text-[#f5f6f8] mb-4">
        {title}
      </h2>
      <div className="flex gap-5 overflow-x-auto no-scrollbar pb-2 -mx-6 px-6 md:mx-0 md:px-0">
        {children}
      </div>
    </section>
  );
}
