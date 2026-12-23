import { spawn, type ChildProcess } from 'node:child_process';
import type { DatabaseSync } from 'node:sqlite';
import { getSetting } from './db.ts';
import type { DiscoveryItem } from './metadata.ts';

export interface MovieBoxStatus {
  enabled: boolean;
  mode: 'sidecar-live' | 'external-live' | 'cli-ready' | 'tvmaze-fallback';
  connected: boolean;
  baseUrl: string;
  cliInstalled: boolean;
  cliPath: string;
  autoManaged: boolean;
  message: string;
}

const DEFAULT_CANDIDATE_URLS = [
  process.env.MOVIEBOX_API_URL || '',
  'http://127.0.0.1:8000',
  'http://127.0.0.1:8088',
  'http://127.0.0.1:5000',
].filter(Boolean);

let managedSidecar: ChildProcess | null = null;
let detectedCliPath = '';
let activeBaseUrl = '';

function checkBinary(bin: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { shell: false, stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(false);
    }, 2500);
    child.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

async function probeMovieBoxEndpoint(baseUrl: string, token = '', timeoutMs = 1800): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.hostname === '169.254.169.254' || parsed.hostname === 'metadata.google.internal') return false;

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const probes = ['/health', '/api/health', '/docs', '/'];
  for (const probe of probes) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${probe}`, {
        signal: controller.signal,
        headers,
      });
      if (res.ok || res.status === 401 || res.status === 403) {
        return true;
      }
    } catch {
      // try next probe
    } finally {
      clearTimeout(timer);
    }
  }
  return false;
}

/**
 * Discovers or launches a local moviebox-api sidecar automatically with zero Admin setup required.
 * Never throws or blocks OwnWatch startup if moviebox-api is unavailable on the host.
 */
export async function bootstrapMovieBox(db: DatabaseSync): Promise<MovieBoxStatus> {
  const cfg = getSetting<Record<string, unknown>>(db, 'downloader', {});
  const configuredUrl = String(cfg.base_url || '').trim();
  const token = String(cfg.token || '').trim();

  // 1. Detect installed CLI binary (`moviebox` or `moviebox-api`)
  if (!detectedCliPath) {
    for (const candidate of ['moviebox', 'moviebox-api']) {
      if (await checkBinary(candidate, ['--help'])) {
        detectedCliPath = candidate;
        break;
      }
    }
  }

  // 2. Check configured or default local loopback URLs
  const urlsToTry = Array.from(new Set([configuredUrl, ...DEFAULT_CANDIDATE_URLS].filter(Boolean)));
  for (const url of urlsToTry) {
    if (await probeMovieBoxEndpoint(url, token)) {
      activeBaseUrl = url;
      const isManaged = Boolean(managedSidecar && !managedSidecar.killed);
      return {
        enabled: true,
        mode: isManaged ? 'sidecar-live' : 'external-live',
        connected: true,
        baseUrl: url,
        cliInstalled: Boolean(detectedCliPath),
        cliPath: detectedCliPath,
        autoManaged: isManaged,
        message: isManaged
          ? `MovieBox-API sidecar running automatically at ${url}`
          : `Connected automatically to MovieBox-API at ${url}`,
      };
    }
  }

  // 3. Auto-start local FastAPI moviebox sidecar if MOVIEBOX_SIDECAR_DIR or uvicorn script exists
  const sidecarDir = process.env.MOVIEBOX_SIDECAR_DIR || '';
  if (sidecarDir && !managedSidecar) {
    try {
      const py = process.platform === 'win32' ? 'python' : 'python3';
      managedSidecar = spawn(
        py,
        ['-m', 'uvicorn', 'api:app', '--host', '127.0.0.1', '--port', '8000'],
        { cwd: sidecarDir, shell: false, stdio: 'ignore' }
      );
      managedSidecar.on('exit', () => {
        managedSidecar = null;
      });
    } catch {
      managedSidecar = null;
    }
  }

  if (detectedCliPath) {
    return {
      enabled: true,
      mode: 'cli-ready',
      connected: false,
      baseUrl: configuredUrl || 'http://127.0.0.1:8000',
      cliInstalled: true,
      cliPath: detectedCliPath,
      autoManaged: false,
      message: `CLI (${detectedCliPath}) detected locally. Start a MovieBox FastAPI server on port 8000 for live HTTP queries, or use built-in zero-config discovery.`,
    };
  }

  return {
    enabled: true,
    mode: 'tvmaze-fallback',
    connected: false,
    baseUrl: configuredUrl || 'http://127.0.0.1:8000',
    cliInstalled: false,
    cliPath: '',
    autoManaged: false,
    message: 'Auto-discovery active. Using zero-config TVmaze & local cache until a MovieBox-API server is detected on port 8000.',
  };
}

export function stopMovieBoxSidecar(): void {
  if (managedSidecar && !managedSidecar.killed) {
    managedSidecar.kill('SIGTERM');
    managedSidecar = null;
  }
}

/**
 * Searches the active MovieBox-API instance across common endpoint conventions
 * (/api/search, /search, /api/v1/search) and normalizes results into DiscoveryItem[].
 */
export async function searchMovieBox(db: DatabaseSync, query: string): Promise<DiscoveryItem[]> {
  const q = query.trim();
  if (!q) return [];
  const cfg = getSetting<Record<string, unknown>>(db, 'downloader', {});
  const token = String(cfg.token || '').trim();
  const baseUrl = activeBaseUrl || String(cfg.base_url || '').trim();
  if (!baseUrl) return [];

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const paths = [
    `/api/search?q=${encodeURIComponent(q)}`,
    `/search?query=${encodeURIComponent(q)}`,
    `/api/v1/search?keyword=${encodeURIComponent(q)}`,
  ];

  for (const p of paths) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${p}`, {
        signal: controller.signal,
        headers,
      });
      if (!res.ok) continue;
      const raw = await res.json() as unknown;
      const list = Array.isArray(raw)
        ? raw
        : (raw && typeof raw === 'object' && Array.isArray((raw as { results?: unknown[] }).results))
          ? (raw as { results: unknown[] }).results
          : (raw && typeof raw === 'object' && Array.isArray((raw as { data?: unknown[] }).data))
            ? (raw as { data: unknown[] }).data
            : [];

      if (list.length === 0) continue;
      return list.slice(0, 12).map((entry, idx) => {
        const obj = (entry || {}) as Record<string, unknown>;
        const rawType = String(obj.type || obj.media_type || 'movie').toLowerCase();
        const type: 'movie' | 'series' | 'anime' =
          rawType.includes('anime') ? 'anime' : rawType.includes('tv') || rawType.includes('series') ? 'series' : 'movie';
        return {
          externalId: `moviebox:${String(obj.id || obj.slug || idx)}`,
          provider: 'moviebox' as DiscoveryItem['provider'],
          type,
          title: String(obj.title || obj.name || 'Untitled'),
          year: Number(String(obj.year || obj.release_date || '').slice(0, 4)) || 0,
          rating: Number(obj.rating || obj.vote_average || 0),
          overview: String(obj.overview || obj.description || ''),
          genres: Array.isArray(obj.genres) ? obj.genres.map(String) : [],
          posterUrl: String(obj.poster || obj.poster_url || obj.cover || ''),
          inLibrary: false,
        };
      });
    } catch {
      // continue to next convention
    } finally {
      clearTimeout(timer);
    }
  }
  return [];
}
