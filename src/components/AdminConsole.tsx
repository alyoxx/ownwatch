import { useEffect, useState, useCallback } from 'react';
import {
  HardDrive,
  Users,
  FolderOpen,
  Database,
  Download,
  ScrollText,
  RefreshCw,
  LogOut,
  Trash2,
  Pause,
  Play,
  RotateCw,
  X,
} from 'lucide-react';
import type { AuditLogRow, AuthUser, DownloadJob, LibraryInfo } from '../types';
import { apiFetch, formatBytes, formatSpeed } from '../lib/api';

type AdminTab = 'overview' | 'users' | 'libraries' | 'providers' | 'downloads' | 'logs';

interface AdminConsoleProps {
  user: AuthUser;
  wsEvent: { type: string; payload: Record<string, unknown>; ts: string } | null;
  onSignOut: () => void;
  onLibraryChanged: () => void;
}

interface AdminUserRow {
  id: string;
  username: string;
  displayName: string;
  role: 'Admin' | 'Member' | 'Guest';
  maxConcurrentStreams: number;
  createdAt: string;
  libraryPermissions: Array<{ libraryId: string; canView: boolean; canDownload: boolean }>;
  activeSessions: Array<{ id: string; userAgent: string; ipAddress: string; lastSeenAt: string }>;
}

export function AdminConsole({ user, wsEvent, onSignOut, onLibraryChanged }: AdminConsoleProps) {
  const [tab, setTab] = useState<AdminTab>('overview');
  const [overview, setOverview] = useState<{
    stats: Record<string, number>;
    paths: Record<string, string>;
    auditLogs: AuditLogRow[];
  } | null>(null);
  const [engine, setEngine] = useState<{
    runtime: { name: string; version: string; platform: string; arch: string; uptimeSec: number };
    database: { engine: string; path: string };
    ffmpeg: { available: boolean; version: string; hwAccels: string[] };
    moviebox: { connected: boolean; mode: string; baseUrl: string; cliInstalled: boolean; message: string };
  } | null>(null);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [libraries, setLibraries] = useState<LibraryInfo[]>([]);
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [scanProgress, setScanProgress] = useState<{ active: boolean; percent: number; message: string }>({
    active: false,
    percent: 0,
    message: '',
  });
  const [feedback, setFeedback] = useState('');

  // Forms
  const [newUser, setNewUser] = useState({ username: '', displayName: '', password: '', role: 'Member', maxConcurrentStreams: 2 });
  const [newLib, setNewLib] = useState({ name: '', mediaType: 'movie', rootPath: '' });
  const [providers, setProviders] = useState({
    tvmazeEnabled: true,
    tvmazeUrl: 'https://api.tvmaze.com',
    tmdbEnabled: false,
    tmdbKey: '',
    tmdbHasKey: false,
    omdbEnabled: false,
    omdbKey: '',
    omdbHasKey: false,
  });
  const [dlConfig, setDlConfig] = useState({
    enabled: false,
    baseUrl: '',
    token: '',
    hasToken: false,
    moviesRoot: '',
    seriesRoot: '',
    maxConcurrent: 2,
    maxRetries: 3,
    writeSidecar: true,
  });
  const [newDl, setNewDl] = useState({ title: '', year: '2026', mediaType: 'movie', seasonNumber: '1', episodeNumber: '1', quality: '1080p' });
  const [testResult, setTestResult] = useState('');

  const loadAll = useCallback(async () => {
    const [ov, eng, usr, libs, prov, dl] = await Promise.all([
      apiFetch<NonNullable<typeof overview>>('/api/admin/overview'),
      apiFetch<NonNullable<typeof engine>>('/api/engine/status'),
      apiFetch<{ users: AdminUserRow[] }>('/api/admin/users'),
      apiFetch<LibraryInfo[]>('/api/libraries'),
      apiFetch<{
        providers: {
          tvmaze: { enabled: boolean; base_url: string };
          tmdb: { enabled: boolean; hasKey: boolean };
          omdb: { enabled: boolean; hasKey: boolean };
        };
      }>('/api/admin/providers'),
      apiFetch<{ config: typeof dlConfig; jobs: DownloadJob[] }>('/api/admin/downloads'),
    ]);
    setOverview(ov);
    setEngine(eng);
    setUsers(usr.users);
    setLibraries(libs);
    setProviders((prev) => ({
      ...prev,
      tvmazeEnabled: prov.providers.tvmaze.enabled,
      tvmazeUrl: prov.providers.tvmaze.base_url || 'https://api.tvmaze.com',
      tmdbEnabled: prov.providers.tmdb.enabled,
      tmdbHasKey: prov.providers.tmdb.hasKey,
      omdbEnabled: prov.providers.omdb.enabled,
      omdbHasKey: prov.providers.omdb.hasKey,
    }));
    setDlConfig((prev) => ({ ...prev, ...dl.config, token: '' }));
    setJobs(dl.jobs);
  }, []);

  useEffect(() => {
    loadAll().catch(() => {});
  }, [loadAll]);

  // React to live WebSocket events from Go/Express hub
  useEffect(() => {
    if (!wsEvent) return;
    if (wsEvent.type === 'scan:started') {
      setScanProgress({ active: true, percent: 5, message: `Scanning ${String(wsEvent.payload.library || 'libraries')}…` });
    } else if (wsEvent.type === 'scan:progress') {
      setScanProgress({
        active: true,
        percent: Number(wsEvent.payload.percent || 0),
        message: String(wsEvent.payload.message || 'Scanning…'),
      });
    } else if (wsEvent.type === 'scan:completed') {
      setScanProgress({ active: false, percent: 100, message: 'Library scan completed.' });
      loadAll().catch(() => {});
      onLibraryChanged();
    } else if (wsEvent.type === 'download:updated' || wsEvent.type === 'download:completed') {
      const updatedJob = wsEvent.payload as unknown as DownloadJob;
      setJobs((prev) => {
        const idx = prev.findIndex((j) => j.id === updatedJob.id);
        if (idx === -1) return [updatedJob, ...prev];
        const next = [...prev];
        next[idx] = updatedJob;
        return next;
      });
      if (wsEvent.type === 'download:completed') {
        loadAll().catch(() => {});
      }
    }
  }, [wsEvent, loadAll, onLibraryChanged]);

  const showNotice = (msg: string) => {
    setFeedback(msg);
    setTimeout(() => setFeedback((cur) => (cur === msg ? '' : cur)), 4500);
  };

  const handleScan = async () => {
    await apiFetch('/api/admin/scan', { method: 'POST', body: JSON.stringify({ libraryName: 'All Libraries' }) });
    showNotice('Library scan started.');
  };

  const handleClearCache = async () => {
    await apiFetch('/api/admin/cache/clear', { method: 'POST' });
    showNotice('External metadata cache cleared. Local sidecars preserved.');
    loadAll();
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/admin/users', { method: 'POST', body: JSON.stringify(newUser) });
      setNewUser({ username: '', displayName: '', password: '', role: 'Member', maxConcurrentStreams: 2 });
      showNotice('Account created.');
      loadAll();
    } catch (err: unknown) {
      showNotice(err instanceof Error ? err.message : 'Could not create account');
    }
  };

  const handleUpdateUser = async (id: string, patch: Record<string, unknown>) => {
    await apiFetch(`/api/admin/users/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
    showNotice('Permissions updated.');
    loadAll();
  };

  const handleRevokeSession = async (sessionId: string) => {
    await apiFetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    showNotice('Session revoked.');
    loadAll();
  };

  const handleCreateLibrary = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/admin/libraries', { method: 'POST', body: JSON.stringify(newLib) });
      setNewLib({ name: '', mediaType: 'movie', rootPath: '' });
      showNotice('Library created.');
      loadAll();
      onLibraryChanged();
    } catch (err: unknown) {
      showNotice(err instanceof Error ? err.message : 'Unable to create library');
    }
  };

  const handleDeleteLibrary = async (id: string) => {
    await apiFetch(`/api/admin/libraries/${encodeURIComponent(id)}`, { method: 'DELETE' });
    showNotice('Library removed.');
    loadAll();
    onLibraryChanged();
  };

  const handleSaveProviders = async (e: React.FormEvent) => {
    e.preventDefault();
    await apiFetch('/api/admin/providers', {
      method: 'PUT',
      body: JSON.stringify({
        providers: {
          local: { enabled: true },
          tvmaze: { enabled: providers.tvmazeEnabled, base_url: providers.tvmazeUrl },
          tmdb: { enabled: providers.tmdbEnabled, api_key: providers.tmdbKey || undefined },
          omdb: { enabled: providers.omdbEnabled, api_key: providers.omdbKey || undefined },
        },
      }),
    });
    setProviders((prev) => ({ ...prev, tmdbKey: '', omdbKey: '' }));
    showNotice('Metadata provider settings saved.');
    loadAll();
  };

  const handleTestProvider = async (provider: 'tvmaze' | 'tmdb' | 'omdb' | 'moviebox-api') => {
    setTestResult('Testing connection…');
    const body =
      provider === 'tvmaze'
        ? { provider, baseUrl: providers.tvmazeUrl }
        : provider === 'tmdb'
          ? { provider, apiKey: providers.tmdbKey }
          : provider === 'omdb'
            ? { provider, apiKey: providers.omdbKey }
            : { provider, baseUrl: dlConfig.baseUrl, token: dlConfig.token };
    try {
      const res = await apiFetch<{ ok: boolean; latencyMs: number; message: string }>('/api/admin/providers/test', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      setTestResult(`${provider}: ${res.message} (${res.latencyMs} ms)`);
    } catch (err: unknown) {
      setTestResult(err instanceof Error ? err.message : 'Connection test failed');
    }
  };

  const handleSaveDownloader = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/admin/downloads/config', {
        method: 'PUT',
        body: JSON.stringify(dlConfig),
      });
      setDlConfig((prev) => ({ ...prev, token: '' }));
      showNotice('Downloader configuration saved.');
      loadAll();
    } catch (err: unknown) {
      showNotice(err instanceof Error ? err.message : 'Unable to save downloader configuration');
    }
  };

  const handleQueueDownload = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/admin/downloads', {
        method: 'POST',
        body: JSON.stringify({
          title: newDl.title,
          year: Number(newDl.year || 0),
          mediaType: newDl.mediaType,
          seasonNumber: newDl.mediaType === 'movie' ? null : Number(newDl.seasonNumber || 1),
          episodeNumber: newDl.mediaType === 'movie' ? null : Number(newDl.episodeNumber || 1),
          quality: newDl.quality,
        }),
      });
      setNewDl((prev) => ({ ...prev, title: '' }));
      setTab('downloads');
      showNotice('Download job added to atomic staging queue.');
      loadAll();
    } catch (err: unknown) {
      showNotice(err instanceof Error ? err.message : 'Unable to queue download');
    }
  };

  const handleJobAction = async (id: string, action: 'pause' | 'resume' | 'retry' | 'cancel') => {
    await apiFetch(`/api/admin/downloads/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
    loadAll();
  };

  const navItems: Array<{ id: AdminTab; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'Overview', icon: <HardDrive className="h-4 w-4" /> },
    { id: 'users', label: 'Users & RBAC', icon: <Users className="h-4 w-4" /> },
    { id: 'libraries', label: 'Libraries', icon: <FolderOpen className="h-4 w-4" /> },
    { id: 'providers', label: 'Providers', icon: <Database className="h-4 w-4" /> },
    { id: 'downloads', label: 'Downloads', icon: <Download className="h-4 w-4" /> },
    { id: 'logs', label: 'Audit Logs', icon: <ScrollText className="h-4 w-4" /> },
  ];

  return (
    <div className="max-w-[1400px] mx-auto px-6 md:px-10 pt-24 pb-20">
      <div className="grid grid-cols-1 lg:grid-cols-[232px_1fr] gap-8 items-start">
        {/* Sidebar */}
        <aside className="lg:sticky lg:top-24 flex lg:flex-col gap-1 overflow-x-auto no-scrollbar pb-2 lg:pb-0">
          <div className="hidden lg:block px-3 pb-3 mb-2 border-b border-white/10">
            <div className="font-display text-[15px] font-semibold text-[#f5f6f8]">Administration</div>
            <div className="text-[12px] text-[#697282] mt-0.5 truncate">{user.displayName}</div>
          </div>

          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={`flex items-center gap-2.5 squircle-sm px-3 py-2 text-[13px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                tab === item.id
                  ? 'bg-white/10 text-[#f5f6f8]'
                  : 'text-[#98a0ae] hover:bg-white/[0.04] hover:text-white'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}

          <div className="lg:mt-6 lg:pt-4 lg:border-t lg:border-white/10 ml-auto lg:ml-0">
            <button
              type="button"
              onClick={onSignOut}
              className="flex w-full items-center gap-2.5 squircle-sm px-3 py-2 text-[13px] font-medium text-[#98a0ae] hover:bg-white/[0.04] hover:text-rose-300 transition-colors whitespace-nowrap"
            >
              <LogOut className="h-4 w-4" />
              <span>Sign Out</span>
            </button>
          </div>
        </aside>

        {/* Main Admin Content */}
        <div className="min-w-0 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-white/10">
            <div>
              <h1 className="font-display text-2xl font-semibold text-[#f5f6f8]">
                {navItems.find((n) => n.id === tab)?.label}
              </h1>
              {feedback ? <p className="mt-1 text-[13px] text-[#9ec2ff]">{feedback}</p> : null}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleScan}
                className="inline-flex items-center gap-2 squircle-sm bg-[#f5f6f8] px-4 py-2 text-[13px] font-semibold text-[#08090c] hover:bg-white transition-colors whitespace-nowrap"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Scan Libraries</span>
              </button>
              <button
                type="button"
                onClick={handleClearCache}
                className="squircle-sm border border-white/12 px-4 py-2 text-[13px] font-medium text-[#f5f6f8] hover:bg-white/8 transition-colors whitespace-nowrap"
              >
                Clear Cache
              </button>
            </div>
          </div>

          {scanProgress.active || scanProgress.percent === 100 ? (
            <div className="squircle border border-white/10 bg-[#11131a] p-4">
              <div className="flex items-center justify-between text-[13px] mb-2">
                <span className="text-[#f5f6f8]">{scanProgress.message}</span>
                <span className="font-mono text-[#98a0ae] tabular-nums">{scanProgress.percent}%</span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-[#4f8df9] transition-all duration-300"
                  style={{ width: `${scanProgress.percent}%` }}
                />
              </div>
            </div>
          ) : null}

          {/* OVERVIEW */}
          {tab === 'overview' && overview ? (
            <div className="space-y-8">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                {[
                  ['Library Titles', `${overview.stats.mediaCount}`, `${overview.stats.episodeCount} episodes`],
                  ['Library Footprint', formatBytes(overview.stats.librarySizeBytes), 'Direct Play only'],
                  ['SQLite WAL DB', formatBytes(overview.stats.sqliteSizeBytes), `${overview.stats.metadataCacheEntries} cached entries`],
                  ['Active Accounts', `${overview.stats.userCount}`, `${overview.stats.activeSessions} sessions · ${overview.stats.activeStreams} streams`],
                ].map(([label, value, sub]) => (
                  <div key={label} className="squircle border border-white/10 ow-card-surface p-5">
                    <div className="text-[12px] text-[#98a0ae]">{label}</div>
                    <div className="mt-2 font-mono text-2xl font-semibold text-[#f5f6f8] tabular-nums">{value}</div>
                    <div className="mt-1 text-[12px] text-[#697282] tabular-nums">{sub}</div>
                  </div>
                ))}
              </div>

              {engine ? (
                <div className="squircle border border-white/10 ow-card-surface overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-white/10 text-[13px] font-medium text-[#f5f6f8]">
                    Engine &amp; Background Services
                  </div>
                  <dl className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-white/8 text-[13px]">
                    <div className="p-5 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[#98a0ae]">Runtime</dt>
                        <dd className="font-mono text-[#f5f6f8]">{engine.runtime.name} {engine.runtime.version}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[#98a0ae]">Platform</dt>
                        <dd className="font-mono text-[#f5f6f8]">{engine.runtime.platform}/{engine.runtime.arch}</dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[#98a0ae]">Database</dt>
                        <dd className="font-mono text-[#f5f6f8]">{engine.database.engine}</dd>
                      </div>
                    </div>
                    <div className="p-5 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[#98a0ae]">FFmpeg Transcoder</dt>
                        <dd className="font-mono text-[#f5f6f8]">
                          {engine.ffmpeg.available ? `Installed (${engine.ffmpeg.version})` : 'Not installed on host'}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[#98a0ae]">MovieBox-API Sidecar</dt>
                        <dd className="font-mono text-[#f5f6f8]">
                          {engine.moviebox.connected
                            ? `Connected (${engine.moviebox.baseUrl})`
                            : engine.moviebox.cliInstalled
                              ? 'CLI detected'
                              : 'Auto-discovery active'}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-[#98a0ae]">Discovery Fallback</dt>
                        <dd className="text-[#c7cdd8]">TVmaze + Local Cache</dd>
                      </div>
                    </div>
                  </dl>
                </div>
              ) : null}

              <div className="squircle border border-white/10 bg-[#11131a] overflow-hidden">
                <div className="px-5 py-3.5 border-b border-white/10 text-[13px] font-medium text-[#f5f6f8]">
                  Storage Paths (Cross-Platform Normalized)
                </div>
                <dl className="divide-y divide-white/8 text-[13px]">
                  {[
                    ['Data Directory', overview.paths.dataDir],
                    ['Media Root', overview.paths.mediaDir],
                    ['Atomic Staging (.part)', overview.paths.stagingDir],
                  ].map(([k, v]) => (
                    <div key={k} className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-5 py-3">
                      <dt className="text-[#98a0ae]">{k}</dt>
                      <dd className="font-mono text-[12px] text-[#f5f6f8] break-all">{v}</dd>
                    </div>
                  ))}
                </dl>
              </div>

              <div className="squircle border border-white/10 bg-[#11131a] overflow-hidden">
                <div className="px-5 py-3.5 border-b border-white/10 text-[13px] font-medium text-[#f5f6f8]">
                  Recent Activity
                </div>
                <div className="divide-y divide-white/8">
                  {overview.auditLogs.slice(0, 6).map((log) => (
                    <div key={log.id} className="flex flex-wrap items-baseline justify-between gap-2 px-5 py-3 text-[13px]">
                      <div className="min-w-0">
                        <span className="font-mono text-[12px] text-[#c7cdd8]">{log.action}</span>
                        <span className="mx-2 text-[#697282]">·</span>
                        <span className="text-[#98a0ae]">{log.target}</span>
                      </div>
                      <span className="font-mono text-[11px] text-[#697282] tabular-nums">{log.created_at}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {/* USERS & RBAC */}
          {tab === 'users' ? (
            <div className="space-y-8">
              <form onSubmit={handleCreateUser} className="squircle border border-white/10 bg-[#11131a] p-5 space-y-4">
                <div className="text-[14px] font-medium text-[#f5f6f8]">Add Account</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                  <input
                    required
                    value={newUser.username}
                    onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
                    placeholder="Username"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                  />
                  <input
                    value={newUser.displayName}
                    onChange={(e) => setNewUser({ ...newUser, displayName: e.target.value })}
                    placeholder="Display name"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                  />
                  <input
                    required
                    type="password"
                    minLength={8}
                    value={newUser.password}
                    onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                    placeholder="Password (8+ chars)"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                  />
                  <select
                    value={newUser.role}
                    onChange={(e) => setNewUser({ ...newUser, role: e.target.value })}
                    className="squircle-sm border border-white/12 bg-[#171a23] px-3 py-2 text-[13px] text-[#f5f6f8] focus:border-[#4f8df9] focus:outline-none"
                  >
                    <option value="Member">Member</option>
                    <option value="Guest">Guest</option>
                    <option value="Admin">Admin</option>
                  </select>
                  <button
                    type="submit"
                    className="squircle-sm bg-[#f5f6f8] px-4 py-2 text-[13px] font-semibold text-[#08090c] hover:bg-white transition-colors"
                  >
                    Create User
                  </button>
                </div>
              </form>

              <div className="squircle border border-white/10 bg-[#11131a] divide-y divide-white/10">
                {users.map((u) => (
                  <div key={u.id} className="p-5 space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-4">
                      <div>
                        <div className="font-display text-[15px] font-medium text-[#f5f6f8]">
                          {u.displayName}
                          <span className="ml-2 font-mono text-[12px] text-[#697282]">@{u.username}</span>
                        </div>
                        <div className="mt-0.5 text-[12px] text-[#98a0ae] tabular-nums">
                          {u.activeSessions.length} active session{u.activeSessions.length === 1 ? '' : 's'}
                        </div>
                      </div>
                      <div className="flex items-center gap-3 text-[13px]">
                        <select
                          value={u.role}
                          aria-label={`Role for ${u.username}`}
                          onChange={(e) => handleUpdateUser(u.id, { role: e.target.value })}
                          className="squircle-sm border border-white/12 bg-[#171a23] px-3 py-1.5 text-[12px] text-[#f5f6f8]"
                        >
                          <option value="Admin">Admin</option>
                          <option value="Member">Member</option>
                          <option value="Guest">Guest</option>
                        </select>
                        <label className="flex items-center gap-1.5 text-[12px] text-[#98a0ae]">
                          <span>Max streams</span>
                          <input
                            type="number"
                            min={1}
                            max={20}
                            value={u.maxConcurrentStreams}
                            onChange={(e) => handleUpdateUser(u.id, { maxConcurrentStreams: Number(e.target.value) })}
                            className="w-14 squircle-sm border border-white/12 bg-black/35 px-2 py-1 font-mono text-[12px] text-[#f5f6f8] tabular-nums"
                          />
                        </label>
                      </div>
                    </div>

                    {u.role !== 'Admin' ? (
                      <div className="flex flex-wrap items-center gap-4 text-[12px] text-[#c7cdd8]">
                        <span className="text-[#697282]">Library access:</span>
                        {libraries.map((lib) => {
                          const checked = u.libraryPermissions.some((p) => p.libraryId === lib.id && p.canView);
                          return (
                            <label key={lib.id} className="inline-flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => {
                                  const existingIds = u.libraryPermissions.filter((p) => p.canView).map((p) => p.libraryId);
                                  const next = e.target.checked
                                    ? Array.from(new Set([...existingIds, lib.id]))
                                    : existingIds.filter((id) => id !== lib.id);
                                  handleUpdateUser(u.id, { libraryIds: next });
                                }}
                                className="accent-[#4f8df9]"
                              />
                              <span>{lib.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    ) : null}

                    {u.activeSessions.length > 0 ? (
                      <div className="space-y-1.5 pt-2 border-t border-white/8">
                        {u.activeSessions.map((ses) => (
                          <div key={ses.id} className="flex items-center justify-between gap-4 text-[12px] text-[#98a0ae]">
                            <span className="truncate font-mono">{ses.ipAddress || 'local'} · {ses.userAgent.slice(0, 48)}</span>
                            <button
                              type="button"
                              onClick={() => handleRevokeSession(ses.id)}
                              className="text-rose-300 hover:text-rose-200 transition-colors whitespace-nowrap"
                            >
                              Revoke
                            </button>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* LIBRARIES */}
          {tab === 'libraries' ? (
            <div className="space-y-6">
              <form onSubmit={handleCreateLibrary} className="squircle border border-white/10 bg-[#11131a] p-5 space-y-4">
                <div className="text-[14px] font-medium text-[#f5f6f8]">Add Library</div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <input
                    required
                    value={newLib.name}
                    onChange={(e) => setNewLib({ ...newLib, name: e.target.value })}
                    placeholder="Documentaries"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8]"
                  />
                  <select
                    value={newLib.mediaType}
                    onChange={(e) => setNewLib({ ...newLib, mediaType: e.target.value })}
                    className="squircle-sm border border-white/12 bg-[#171a23] px-3 py-2 text-[13px] text-[#f5f6f8]"
                  >
                    <option value="movie">Movies</option>
                    <option value="series">Series</option>
                    <option value="anime">Anime</option>
                  </select>
                  <input
                    value={newLib.rootPath}
                    onChange={(e) => setNewLib({ ...newLib, rootPath: e.target.value })}
                    placeholder="Folder name (optional)"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8]"
                  />
                  <button
                    type="submit"
                    className="squircle-sm bg-[#f5f6f8] px-4 py-2 text-[13px] font-semibold text-[#08090c] hover:bg-white transition-colors"
                  >
                    Add Library
                  </button>
                </div>
              </form>

              <div className="squircle border border-white/10 bg-[#11131a] overflow-x-auto">
                <table className="w-full text-left text-[13px]">
                  <thead className="border-b border-white/10 text-[12px] text-[#98a0ae]">
                    <tr>
                      <th className="px-5 py-3 font-medium">Name</th>
                      <th className="px-5 py-3 font-medium">Type</th>
                      <th className="px-5 py-3 font-medium">Root Path</th>
                      <th className="px-5 py-3 font-medium text-right">Titles</th>
                      <th className="px-5 py-3 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/8">
                    {libraries.map((lib) => (
                      <tr key={lib.id} className="hover:bg-white/[0.02]">
                        <td className="px-5 py-3 font-medium text-[#f5f6f8]">{lib.name}</td>
                        <td className="px-5 py-3 capitalize text-[#98a0ae]">{lib.mediaType}</td>
                        <td className="px-5 py-3 font-mono text-[12px] text-[#98a0ae]">{lib.rootPath}</td>
                        <td className="px-5 py-3 text-right font-mono tabular-nums text-[#f5f6f8]">{lib.itemCount}</td>
                        <td className="px-5 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => handleDeleteLibrary(lib.id)}
                            aria-label={`Remove ${lib.name}`}
                            className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#98a0ae] hover:bg-rose-500/15 hover:text-rose-300 transition-colors"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}

          {/* METADATA PROVIDERS */}
          {tab === 'providers' ? (
            <form onSubmit={handleSaveProviders} className="squircle border border-white/10 bg-[#11131a] divide-y divide-white/10">
              <div className="p-5 flex items-center justify-between gap-4">
                <div>
                  <div className="font-medium text-[#f5f6f8]">01. Local NFO &amp; metadata.json</div>
                  <div className="text-[12px] text-[#98a0ae] mt-0.5">Highest priority source. Filesystem sidecars always override external providers.</div>
                </div>
                <span className="text-[12px] font-medium text-[#c7cdd8]">Always On</span>
              </div>

              <div className="p-5 space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-medium text-[#f5f6f8]">02. TVmaze API</div>
                    <div className="text-[12px] text-[#98a0ae] mt-0.5">Default zero-config provider for series and anime discovery. No key required.</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => handleTestProvider('tvmaze')}
                      className="text-[12px] text-[#9ec2ff] hover:underline whitespace-nowrap"
                    >
                      Test Connection
                    </button>
                    <input
                      type="checkbox"
                      checked={providers.tvmazeEnabled}
                      onChange={(e) => setProviders({ ...providers, tvmazeEnabled: e.target.checked })}
                      className="accent-[#4f8df9] h-4 w-4"
                    />
                  </div>
                </div>
                <input
                  value={providers.tvmazeUrl}
                  onChange={(e) => setProviders({ ...providers, tvmazeUrl: e.target.value })}
                  className="w-full max-w-md squircle-sm border border-white/12 bg-black/35 px-3 py-2 font-mono text-[12px] text-[#f5f6f8]"
                />
              </div>

              <div className="p-5 space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-medium text-[#f5f6f8]">03. TMDb API (Optional)</div>
                    <div className="text-[12px] text-[#98a0ae] mt-0.5">Movies, backdrops, and discovery lists. {providers.tmdbHasKey ? 'Key configured.' : 'Not configured.'}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => handleTestProvider('tmdb')}
                      className="text-[12px] text-[#9ec2ff] hover:underline whitespace-nowrap"
                    >
                      Test Connection
                    </button>
                    <input
                      type="checkbox"
                      checked={providers.tmdbEnabled}
                      onChange={(e) => setProviders({ ...providers, tmdbEnabled: e.target.checked })}
                      className="accent-[#4f8df9] h-4 w-4"
                    />
                  </div>
                </div>
                <input
                  type="password"
                  value={providers.tmdbKey}
                  onChange={(e) => setProviders({ ...providers, tmdbKey: e.target.value })}
                  placeholder={providers.tmdbHasKey ? 'Leave blank to keep stored key' : 'Enter TMDb API key'}
                  className="w-full max-w-md squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8]"
                />
              </div>

              <div className="p-5 space-y-3">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-medium text-[#f5f6f8]">04. OMDb API (Optional)</div>
                    <div className="text-[12px] text-[#98a0ae] mt-0.5">Fallback IMDb ratings enrichment. {providers.omdbHasKey ? 'Key configured.' : 'Not configured.'}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => handleTestProvider('omdb')}
                      className="text-[12px] text-[#9ec2ff] hover:underline whitespace-nowrap"
                    >
                      Test Connection
                    </button>
                    <input
                      type="checkbox"
                      checked={providers.omdbEnabled}
                      onChange={(e) => setProviders({ ...providers, omdbEnabled: e.target.checked })}
                      className="accent-[#4f8df9] h-4 w-4"
                    />
                  </div>
                </div>
                <input
                  type="password"
                  value={providers.omdbKey}
                  onChange={(e) => setProviders({ ...providers, omdbKey: e.target.value })}
                  placeholder={providers.omdbHasKey ? 'Leave blank to keep stored key' : 'Enter OMDb API key'}
                  className="w-full max-w-md squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8]"
                />
              </div>

              <div className="p-5 flex flex-wrap items-center justify-between gap-4">
                <div className="text-[13px] text-[#9ec2ff]">{testResult}</div>
                <button
                  type="submit"
                  className="squircle-sm bg-[#f5f6f8] px-5 py-2 text-[13px] font-semibold text-[#08090c] hover:bg-white transition-colors"
                >
                  Save Providers
                </button>
              </div>
            </form>
          ) : null}

          {/* DOWNLOADS & MOVIEBOX ADAPTER */}
          {tab === 'downloads' ? (
            <div className="space-y-6">
              <form onSubmit={handleSaveDownloader} className="squircle border border-white/10 bg-[#11131a] p-5 space-y-4">
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="font-medium text-[#f5f6f8]">MovieBox-API Adapter (Auto-Enabled)</div>
                    <div className="text-[12px] text-[#98a0ae] mt-0.5">Enabled automatically with zero setup. Discovers local sidecar endpoints and falls back cleanly to TVmaze if offline.</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => handleTestProvider('moviebox-api')}
                      className="text-[12px] text-[#9ec2ff] hover:underline whitespace-nowrap"
                    >
                      Test Connection
                    </button>
                    <input
                      type="checkbox"
                      checked={dlConfig.enabled}
                      onChange={(e) => setDlConfig({ ...dlConfig, enabled: e.target.checked })}
                      className="accent-[#4f8df9] h-4 w-4"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <input
                    value={dlConfig.baseUrl}
                    onChange={(e) => setDlConfig({ ...dlConfig, baseUrl: e.target.value })}
                    placeholder="Base URL (e.g. http://192.168.1.20:8080)"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 font-mono text-[12px] text-[#f5f6f8]"
                  />
                  <input
                    type="password"
                    value={dlConfig.token}
                    onChange={(e) => setDlConfig({ ...dlConfig, token: e.target.value })}
                    placeholder={dlConfig.hasToken ? 'Token saved (leave blank to keep)' : 'Optional Bearer token'}
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8]"
                  />
                  <input
                    value={dlConfig.moviesRoot}
                    onChange={(e) => setDlConfig({ ...dlConfig, moviesRoot: e.target.value })}
                    placeholder="Movies target root"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 font-mono text-[12px] text-[#f5f6f8]"
                  />
                  <input
                    value={dlConfig.seriesRoot}
                    onChange={(e) => setDlConfig({ ...dlConfig, seriesRoot: e.target.value })}
                    placeholder="Series target root"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 font-mono text-[12px] text-[#f5f6f8]"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-4 pt-1">
                  <div className="flex items-center gap-4 text-[12px] text-[#98a0ae]">
                    <label className="flex items-center gap-1.5">
                      <span>Max concurrent</span>
                      <input
                        type="number"
                        min={1}
                        max={8}
                        value={dlConfig.maxConcurrent}
                        onChange={(e) => setDlConfig({ ...dlConfig, maxConcurrent: Number(e.target.value) })}
                        className="w-12 squircle-sm border border-white/12 bg-black/35 px-2 py-1 font-mono text-[#f5f6f8] tabular-nums"
                      />
                    </label>
                    <label className="flex items-center gap-1.5">
                      <span>Retries</span>
                      <input
                        type="number"
                        min={0}
                        max={10}
                        value={dlConfig.maxRetries}
                        onChange={(e) => setDlConfig({ ...dlConfig, maxRetries: Number(e.target.value) })}
                        className="w-12 squircle-sm border border-white/12 bg-black/35 px-2 py-1 font-mono text-[#f5f6f8] tabular-nums"
                      />
                    </label>
                  </div>
                  <div className="flex items-center gap-3">
                    {testResult ? <span className="text-[12px] text-[#9ec2ff]">{testResult}</span> : null}
                    <button
                      type="submit"
                      className="squircle-sm bg-[#f5f6f8] px-4 py-2 text-[13px] font-semibold text-[#08090c] hover:bg-white transition-colors"
                    >
                      Save Settings
                    </button>
                  </div>
                </div>
              </form>

              <form onSubmit={handleQueueDownload} className="squircle border border-white/10 bg-[#11131a] p-5 space-y-3">
                <div className="text-[14px] font-medium text-[#f5f6f8]">Queue Test Atomic Ingest Job</div>
                <div className="grid grid-cols-1 sm:grid-cols-6 gap-3">
                  <input
                    required
                    value={newDl.title}
                    onChange={(e) => setNewDl({ ...newDl, title: e.target.value })}
                    placeholder="Title"
                    className="sm:col-span-2 squircle-sm border border-white/12 bg-black/35 px-3 py-2 text-[13px] text-[#f5f6f8]"
                  />
                  <input
                    value={newDl.year}
                    onChange={(e) => setNewDl({ ...newDl, year: e.target.value })}
                    placeholder="Year"
                    className="squircle-sm border border-white/12 bg-black/35 px-3 py-2 font-mono text-[13px] text-[#f5f6f8] tabular-nums"
                  />
                  <select
                    value={newDl.mediaType}
                    onChange={(e) => setNewDl({ ...newDl, mediaType: e.target.value })}
                    className="squircle-sm border border-white/12 bg-[#171a23] px-3 py-2 text-[13px] text-[#f5f6f8]"
                  >
                    <option value="movie">Movie</option>
                    <option value="series">Series</option>
                    <option value="anime">Anime</option>
                  </select>
                  <select
                    value={newDl.quality}
                    onChange={(e) => setNewDl({ ...newDl, quality: e.target.value })}
                    className="squircle-sm border border-white/12 bg-[#171a23] px-3 py-2 text-[13px] text-[#f5f6f8]"
                  >
                    <option value="4K Dolby">4K Dolby</option>
                    <option value="1080p">1080p</option>
                    <option value="720p">720p</option>
                  </select>
                  <button
                    type="submit"
                    className="squircle-sm bg-[#f5f6f8] px-4 py-2 text-[13px] font-semibold text-[#08090c] hover:bg-white transition-colors"
                  >
                    Queue
                  </button>
                </div>
              </form>

              <div className="squircle border border-white/10 bg-[#11131a] divide-y divide-white/8">
                {jobs.length === 0 ? (
                  <div className="p-8 text-center text-[13px] text-[#98a0ae]">
                    Download queue is empty. Completed jobs move atomically from `.part` staging into your library layout.
                  </div>
                ) : (
                  jobs.map((job) => {
                    const pct = job.totalBytes > 0 ? Math.min(100, Math.round((job.bytesDownloaded / job.totalBytes) * 100)) : 0;
                    return (
                      <div key={job.id} className="p-5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="min-w-0">
                            <div className="font-display text-[14px] font-medium text-[#f5f6f8]">
                              {job.title}
                              {job.year ? <span className="ml-1.5 text-[#98a0ae]">({job.year})</span> : null}
                            </div>
                            <div className="mt-0.5 font-mono text-[11px] text-[#697282] truncate">
                              {job.targetPath}
                            </div>
                          </div>
                          <div className="flex items-center gap-3">
                            <span className="text-[12px] capitalize text-[#c7cdd8] tabular-nums">
                              {job.status} · {pct}%
                            </span>
                            {job.status === 'downloading' ? (
                              <button type="button" onClick={() => handleJobAction(job.id, 'pause')} aria-label="Pause download" className="text-[#98a0ae] hover:text-white">
                                <Pause className="h-4 w-4" />
                              </button>
                            ) : null}
                            {job.status === 'paused' ? (
                              <button type="button" onClick={() => handleJobAction(job.id, 'resume')} aria-label="Resume download" className="text-[#98a0ae] hover:text-white">
                                <Play className="h-4 w-4" />
                              </button>
                            ) : null}
                            {job.status === 'failed' ? (
                              <button type="button" onClick={() => handleJobAction(job.id, 'retry')} aria-label="Retry download" className="text-[#98a0ae] hover:text-white">
                                <RotateCw className="h-4 w-4" />
                              </button>
                            ) : null}
                            {['queued', 'downloading', 'paused'].includes(job.status) ? (
                              <button type="button" onClick={() => handleJobAction(job.id, 'cancel')} aria-label="Cancel download" className="text-[#98a0ae] hover:text-rose-300">
                                <X className="h-4 w-4" />
                              </button>
                            ) : null}
                          </div>
                        </div>

                        <div className="h-1.5 w-full rounded-full bg-white/10 overflow-hidden">
                          <div
                            className={`h-full transition-all duration-300 ${
                              job.status === 'completed' ? 'bg-emerald-400' : job.status === 'cancelled' || job.status === 'failed' ? 'bg-rose-400' : 'bg-[#4f8df9]'
                            }`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>

                        <div className="flex items-center justify-between text-[11px] font-mono text-[#697282] tabular-nums">
                          <span>
                            {formatBytes(job.bytesDownloaded)} / {formatBytes(job.totalBytes)}
                          </span>
                          <span>
                            {job.quality} · {formatSpeed(job.speedBps)}
                          </span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : null}

          {/* AUDIT LOGS */}
          {tab === 'logs' && overview ? (
            <div className="squircle border border-white/10 bg-[#11131a] overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead className="border-b border-white/10 text-[#98a0ae]">
                  <tr>
                    <th className="px-4 py-3 font-medium">Time</th>
                    <th className="px-4 py-3 font-medium">Actor</th>
                    <th className="px-4 py-3 font-medium">Action</th>
                    <th className="px-4 py-3 font-medium">Target</th>
                    <th className="px-4 py-3 font-medium">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/8">
                  {overview.auditLogs.map((log) => (
                    <tr key={log.id} className="hover:bg-white/[0.02]">
                      <td className="px-4 py-2.5 font-mono text-[#697282] tabular-nums whitespace-nowrap">{log.created_at}</td>
                      <td className="px-4 py-2.5 text-[#c7cdd8] whitespace-nowrap">{log.actor_name}</td>
                      <td className="px-4 py-2.5 font-mono text-[#f5f6f8] whitespace-nowrap">{log.action}</td>
                      <td className="px-4 py-2.5 text-[#c7cdd8] whitespace-nowrap">{log.target}</td>
                      <td className="px-4 py-2.5 text-[#98a0ae] max-w-md truncate">{log.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
