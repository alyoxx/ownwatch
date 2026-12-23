import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getSetting } from './db.ts';
import { validateExternalUrl } from './stream.ts';

export interface ProviderConfig {
  local: { enabled: boolean };
  tvmaze: { enabled: boolean; base_url: string };
  tmdb: { enabled: boolean; api_key: string };
  omdb: { enabled: boolean; api_key: string };
}

export interface DiscoveryItem {
  externalId: string;
  provider: 'local' | 'tvmaze' | 'tmdb' | 'omdb' | 'moviebox';
  type: 'movie' | 'series' | 'anime';
  title: string;
  year: number;
  rating: number;
  overview: string;
  genres: string[];
  posterUrl: string;
  inLibrary: boolean;
  libraryItemId?: string;
}

const DEFAULT_PROVIDERS: ProviderConfig = {
  local: { enabled: true },
  tvmaze: { enabled: true, base_url: 'https://api.tvmaze.com' },
  tmdb: { enabled: false, api_key: '' },
  omdb: { enabled: false, api_key: '' },
};

function stripHtml(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

function getCached<T>(db: DatabaseSync, key: string): T | null {
  const row = db.prepare(`
    SELECT payload_json, expires_at FROM metadata_cache WHERE cache_key = ?
  `).get(key) as { payload_json: string; expires_at: string } | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare('DELETE FROM metadata_cache WHERE cache_key = ?').run(key);
    return null;
  }
  try {
    return JSON.parse(row.payload_json) as T;
  } catch {
    return null;
  }
}

function setCached(db: DatabaseSync, key: string, provider: string, payload: unknown, ttlHours = 12): void {
  const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
  db.prepare(`
    INSERT INTO metadata_cache (cache_key, provider, payload_json, expires_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at
  `).run(key, provider, JSON.stringify(payload), expiresAt);
}

async function fetchJsonWithTimeout(url: string, timeoutMs = 4500, allowPrivateLan = false): Promise<unknown> {
  const check = validateExternalUrl(url, allowPrivateLan);
  if (!check.ok || !check.url) {
    throw new Error(check.error || 'Unsafe URL rejected');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(check.url.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'OwnWatch/0.3 (+https://github.com/ownwatch/ownwatch)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`Upstream HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function readLocalSidecar(folderPath: string): Record<string, unknown> | null {
  const jsonPath = path.join(folderPath, 'metadata.json');
  if (fs.existsSync(jsonPath)) {
    try {
      return JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

export async function searchTvMaze(db: DatabaseSync, query: string): Promise<DiscoveryItem[]> {
  const q = query.trim();
  if (!q) return [];
  const cacheKey = `tvmaze:search:${q.toLowerCase()}`;
  const cached = getCached<DiscoveryItem[]>(db, cacheKey);
  if (cached) return markInLibrary(db, cached);

  const providers = getSetting<ProviderConfig>(db, 'providers', DEFAULT_PROVIDERS);
  if (!providers.tvmaze?.enabled) return [];

  const baseUrl = providers.tvmaze.base_url || 'https://api.tvmaze.com';
  const url = `${baseUrl.replace(/\/+$/, '')}/search/shows?q=${encodeURIComponent(q)}`;

  try {
    const data = await fetchJsonWithTimeout(url, 4500, false) as Array<{
      show: {
        id: number;
        name: string;
        type?: string;
        genres?: string[];
        premiered?: string;
        rating?: { average?: number | null };
        summary?: string;
        image?: { medium?: string; original?: string };
      };
    }>;

    const results: DiscoveryItem[] = (Array.isArray(data) ? data : []).slice(0, 12).map(({ show }) => {
      const genres = Array.isArray(show.genres) ? show.genres : [];
      const isAnime = show.type?.toLowerCase() === 'animation' || genres.includes('Anime');
      return {
        externalId: `tvmaze:${show.id}`,
        provider: 'tvmaze',
        type: isAnime ? 'anime' : 'series',
        title: show.name || 'Untitled',
        year: show.premiered ? Number(show.premiered.slice(0, 4)) || 0 : 0,
        rating: Number(show.rating?.average || 0),
        overview: stripHtml(show.summary),
        genres,
        posterUrl: show.image?.original || show.image?.medium || '',
        inLibrary: false,
      };
    });

    setCached(db, cacheKey, 'tvmaze', results, 12);
    return markInLibrary(db, results);
  } catch {
    return [];
  }
}

export async function searchTmdb(db: DatabaseSync, query: string): Promise<DiscoveryItem[]> {
  const providers = getSetting<ProviderConfig>(db, 'providers', DEFAULT_PROVIDERS);
  const apiKey = providers.tmdb?.api_key || process.env.TMDB_API_KEY || '';
  if (!providers.tmdb?.enabled || !apiKey) return [];

  const cacheKey = `tmdb:search:${query.trim().toLowerCase()}`;
  const cached = getCached<DiscoveryItem[]>(db, cacheKey);
  if (cached) return markInLibrary(db, cached);

  try {
    const url = `https://api.themoviedb.org/3/search/multi?api_key=${encodeURIComponent(apiKey)}&query=${encodeURIComponent(query.trim())}`;
    const data = await fetchJsonWithTimeout(url, 4500, false) as {
      results?: Array<{
        id: number;
        media_type?: string;
        title?: string;
        name?: string;
        release_date?: string;
        first_air_date?: string;
        vote_average?: number;
        overview?: string;
        poster_path?: string;
      }>;
    };
    const results: DiscoveryItem[] = (data.results || [])
      .filter((r) => r.media_type === 'movie' || r.media_type === 'tv')
      .slice(0, 12)
      .map((r) => ({
        externalId: `tmdb:${r.id}`,
        provider: 'tmdb',
        type: r.media_type === 'movie' ? 'movie' : 'series',
        title: r.title || r.name || 'Untitled',
        year: Number((r.release_date || r.first_air_date || '').slice(0, 4)) || 0,
        rating: Number((r.vote_average || 0).toFixed(1)),
        overview: r.overview || '',
        genres: [],
        posterUrl: r.poster_path ? `https://image.tmdb.org/t/p/w500${r.poster_path}` : '',
        inLibrary: false,
      }));
    setCached(db, cacheKey, 'tmdb', results, 12);
    return markInLibrary(db, results);
  } catch {
    return [];
  }
}

export async function getTrendingDiscovery(db: DatabaseSync): Promise<{ items: DiscoveryItem[]; liveSource: string }> {
  const localRows = db.prepare(`
    SELECT id, type, title, year, rating, overview, genres_json, poster_url, metadata_source
    FROM media_items
    ORDER BY rating DESC, watch_count DESC
    LIMIT 12
  `).all() as Array<{
    id: string;
    type: 'movie' | 'series' | 'anime';
    title: string;
    year: number;
    rating: number;
    overview: string;
    genres_json: string;
    poster_url: string;
    metadata_source: string;
  }>;

  const localItems: DiscoveryItem[] = localRows.map((r) => ({
    externalId: `local:${r.id}`,
    provider: 'local',
    type: r.type,
    title: r.title,
    year: r.year,
    rating: r.rating,
    overview: r.overview,
    genres: safeParseArray(r.genres_json),
    posterUrl: r.poster_url,
    inLibrary: true,
    libraryItemId: r.id,
  }));

  const cacheKey = 'tvmaze:schedule:trending';
  let externalItems = getCached<DiscoveryItem[]>(db, cacheKey);

  if (!externalItems) {
    const providers = getSetting<ProviderConfig>(db, 'providers', DEFAULT_PROVIDERS);
    if (providers.tvmaze?.enabled) {
      const baseUrl = providers.tvmaze.base_url || 'https://api.tvmaze.com';
      try {
        const schedule = await fetchJsonWithTimeout(`${baseUrl.replace(/\/+$/, '')}/shows?page=0`, 4000, false) as Array<{
          id: number;
          name: string;
          type?: string;
          genres?: string[];
          premiered?: string;
          weight?: number;
          rating?: { average?: number | null };
          summary?: string;
          image?: { medium?: string; original?: string };
        }>;
        externalItems = (Array.isArray(schedule) ? schedule : [])
          .filter((s) => (s.rating?.average || 0) >= 8.2 && s.image?.medium)
          .sort((a, b) => (b.weight || 0) - (a.weight || 0))
          .slice(0, 12)
          .map((show) => ({
            externalId: `tvmaze:${show.id}`,
            provider: 'tvmaze' as const,
            type: show.type?.toLowerCase() === 'animation' ? ('anime' as const) : ('series' as const),
            title: show.name,
            year: show.premiered ? Number(show.premiered.slice(0, 4)) || 0 : 0,
            rating: Number(show.rating?.average || 0),
            overview: stripHtml(show.summary),
            genres: show.genres || [],
            posterUrl: show.image?.original || show.image?.medium || '',
            inLibrary: false,
          }));
        setCached(db, cacheKey, 'tvmaze', externalItems, 24);
      } catch {
        externalItems = [];
      }
    } else {
      externalItems = [];
    }
  }

  const markedExternal = markInLibrary(db, externalItems);
  return {
    items: [...localItems, ...markedExternal],
    liveSource: markedExternal.length > 0 ? 'TVmaze + Local Cache' : 'Local SQLite Cache',
  };
}

export async function testProviderConnection(
  provider: 'tvmaze' | 'tmdb' | 'omdb' | 'moviebox-api',
  config: { baseUrl?: string; apiKey?: string; token?: string }
): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const start = Date.now();
  try {
    if (provider === 'tvmaze') {
      const base = (config.baseUrl || 'https://api.tvmaze.com').replace(/\/+$/, '');
      await fetchJsonWithTimeout(`${base}/shows/1`, 4500, false);
      return { ok: true, latencyMs: Date.now() - start, message: 'TVmaze API responded successfully.' };
    }
    if (provider === 'tmdb') {
      if (!config.apiKey) return { ok: false, latencyMs: 0, message: 'Provide a TMDb API key first.' };
      await fetchJsonWithTimeout(`https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(config.apiKey)}`, 4500, false);
      return { ok: true, latencyMs: Date.now() - start, message: 'TMDb API key verified.' };
    }
    if (provider === 'omdb') {
      if (!config.apiKey) return { ok: false, latencyMs: 0, message: 'Provide an OMDb API key first.' };
      const data = await fetchJsonWithTimeout(`https://www.omdbapi.com/?i=tt0133093&apikey=${encodeURIComponent(config.apiKey)}`, 4500, false) as { Response?: string; Error?: string };
      if (data.Response === 'False') return { ok: false, latencyMs: Date.now() - start, message: data.Error || 'OMDb rejected the key.' };
      return { ok: true, latencyMs: Date.now() - start, message: 'OMDb API key verified.' };
    }
    if (provider === 'moviebox-api') {
      if (!config.baseUrl) return { ok: false, latencyMs: 0, message: 'Enter a base URL for your MovieBox-API instance.' };
      const check = validateExternalUrl(config.baseUrl, true);
      if (!check.ok || !check.url) return { ok: false, latencyMs: 0, message: check.error || 'Invalid URL' };
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (config.token) headers.Authorization = `Bearer ${config.token}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      try {
        const res = await fetch(check.url.toString(), { signal: controller.signal, headers });
        return {
          ok: res.ok,
          latencyMs: Date.now() - start,
          message: res.ok ? `Adapter reachable (HTTP ${res.status}).` : `Adapter returned HTTP ${res.status}.`,
        };
      } finally {
        clearTimeout(timer);
      }
    }
    return { ok: false, latencyMs: 0, message: 'Unknown provider' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Connection failed';
    return { ok: false, latencyMs: Date.now() - start, message: msg };
  }
}

function markInLibrary(db: DatabaseSync, items: DiscoveryItem[]): DiscoveryItem[] {
  const existing = db.prepare('SELECT id, LOWER(title) as title_l, year FROM media_items').all() as Array<{
    id: string;
    title_l: string;
    year: number;
  }>;
  const byTitle = new Map<string, string>();
  for (const row of existing) {
    byTitle.set(row.title_l, row.id);
  }
  return items.map((item) => {
    const matchId = byTitle.get(item.title.toLowerCase());
    return matchId ? { ...item, inLibrary: true, libraryItemId: matchId } : item;
  });
}

function safeParseArray(json: string): string[] {
  try {
    const val = JSON.parse(json);
    return Array.isArray(val) ? val.map(String) : [];
  } catch {
    return [];
  }
}
