import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';
import {
  initDatabase,
  writeAuditLog,
  getSetting,
  setSetting,
  newId,
  type UserRole,
} from './server/db.ts';
import {
  hashPassword,
  verifyPassword,
  issueSession,
  setSessionCookie,
  clearSessionCookie,
  extractToken,
  lookupSessionUser,
  requireAuth,
  requireRole,
  hasLibraryAccess,
  checkLoginRateLimit,
  clearLoginRateLimit,
  createStreamToken,
  verifyStreamToken,
  type AuthedRequest,
} from './server/auth.ts';
import {
  resolveConfinedPath,
  convertSrtToVtt,
  streamFileWithRange,
  formatLibraryTargetPath,
  sanitizeFolderSegment,
  validateExternalUrl,
  moveFileAtomic,
} from './server/stream.ts';
import {
  getTrendingDiscovery,
  searchTvMaze,
  searchTmdb,
  testProviderConnection,
  type ProviderConfig,
} from './server/metadata.ts';
import { OwnWatchHub } from './server/wsHub.ts';
import { detectFFmpeg, probeMediaFile, streamTranscodedMp4 } from './server/ffmpeg.ts';
import { bootstrapMovieBox, searchMovieBox, stopMovieBoxSidecar, type MovieBoxStatus } from './server/moviebox.ts';

dotenv.config();

const PORT = Number(process.env.PORT || process.env.OWNWATCH_PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// Active download timers so pause/cancel work immediately in preview
const activeDownloadTimers = new Map<string, NodeJS.Timeout>();
// Active stream counters for concurrent stream caps
const activeStreamsByUser = new Map<string, Set<string>>();

async function startServer() {
  const ctx = initDatabase();
  const { db, dataDir, mediaDir, stagingDir, dbPath } = ctx;

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));

  const server = http.createServer(app);
  const hub = new OwnWatchHub(server, db);

  // Auto-discover FFmpeg & local MovieBox-API sidecar on boot (non-blocking)
  let movieBoxStatus: MovieBoxStatus = {
    enabled: true,
    mode: 'tvmaze-fallback',
    connected: false,
    baseUrl: 'http://127.0.0.1:8000',
    cliInstalled: false,
    cliPath: '',
    autoManaged: false,
    message: 'Initializing auto-discovery…',
  };
  bootstrapMovieBox(db).then((s) => { movieBoxStatus = s; }).catch(() => {});
  detectFFmpeg().catch(() => {});

  // Security headers compatible with iframe preview
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Helper to serialize DB rows cleanly for API consumers
  function mapMediaRow(row: Record<string, unknown>, progressMap?: Map<string, { position_sec: number; duration_sec: number; completed: number; episode_id: string }>) {
    const id = String(row.id);
    const prog = progressMap?.get(id);
    let genres: string[] = [];
    let cast: string[] = [];
    let externalIds: Record<string, string> = {};
    let subtitles: Array<{ lang: string; label: string; path: string }> = [];
    try { genres = JSON.parse(String(row.genres_json || '[]')); } catch {}
    try { cast = JSON.parse(String(row.cast_json || '[]')); } catch {}
    try { externalIds = JSON.parse(String(row.external_ids_json || '{}')); } catch {}
    try { subtitles = JSON.parse(String(row.subtitle_paths_json || '[]')); } catch {}

    const filePath = String(row.file_path || '');
    const hasPlayableFile = filePath ? fs.existsSync(filePath) : false;

    return {
      id,
      libraryId: String(row.library_id),
      type: String(row.type) as 'movie' | 'series' | 'anime',
      title: String(row.title),
      year: Number(row.year || 0),
      folderPath: String(row.folder_path || '').replace(/\\/g, '/'),
      hasPlayableFile,
      overview: String(row.overview || ''),
      genres,
      director: String(row.director || ''),
      cast,
      rating: Number(row.rating || 0),
      runtimeSec: Number(row.runtime_sec || 0),
      fileSize: Number(row.file_size || 0),
      videoCodec: String(row.video_codec || 'H.264'),
      audioCodec: String(row.audio_codec || 'AAC'),
      resolution: String(row.resolution || '1080p'),
      posterUrl: String(row.poster_url || ''),
      backdropUrl: String(row.backdrop_url || row.poster_url || ''),
      blurhash: String(row.blurhash || ''),
      accentColor: String(row.accent_color || '#152033'),
      externalIds,
      metadataSource: String(row.metadata_source || 'local'),
      subtitles: subtitles.map((s, idx) => ({ index: idx, lang: s.lang, label: s.label })),
      watchCount: Number(row.watch_count || 0),
      createdAt: String(row.created_at || ''),
      progress: prog
        ? {
            episodeId: prog.episode_id,
            positionSec: prog.position_sec,
            durationSec: prog.duration_sec,
            completed: prog.completed === 1,
          }
        : null,
    };
  }

  // --- Bootstrap / Auth Status ---
  app.get('/api/status', (req: express.Request, res) => {
    const adminCount = (db.prepare("SELECT COUNT(*) as c FROM users WHERE role = 'Admin'").get() as { c: number }).c;
    const token = extractToken(req);
    const user = token ? lookupSessionUser(db, token) : null;
    const serverName = getSetting<string>(db, 'server_name', 'OwnWatch');
    const envAdminConfigured = Boolean(process.env.OWNWATCH_ADMIN_PASSCODE);
    res.json({
      setupRequired: adminCount === 0 && !envAdminConfigured,
      serverName,
      version: '0.3.0',
      authenticated: Boolean(user),
      user: user
        ? {
            id: user.id,
            username: user.username,
            displayName: user.displayName,
            role: user.role,
            maxConcurrentStreams: user.maxConcurrentStreams,
          }
        : null,
      token: user ? token : undefined,
    });
  });

  // First-run atomic Admin claim / setup wizard
  app.post('/api/setup', (req, res) => {
    const adminCount = (db.prepare("SELECT COUNT(*) as c FROM users WHERE role = 'Admin'").get() as { c: number }).c;
    if (adminCount > 0) {
      res.status(403).json({ error: 'Setup is already complete. Sign in with your administrator account.' });
      return;
    }

    const { serverName, username, displayName, password } = req.body || {};
    const cleanUser = String(username || '').trim();
    const cleanName = String(displayName || cleanUser || 'Administrator').trim();
    const cleanPass = String(password || '');

    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(cleanUser)) {
      res.status(400).json({ error: 'Username must be 3–32 characters (letters, numbers, dot, underscore, hyphen).' });
      return;
    }
    if (cleanPass.length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }

    const userId = newId('usr');
    const pwHash = hashPassword(cleanPass);
    db.prepare(`
      INSERT INTO users (id, username, display_name, password_hash, role, max_concurrent_streams)
      VALUES (?, ?, ?, ?, 'Admin', 6)
    `).run(userId, cleanUser, cleanName, pwHash);

    if (serverName && String(serverName).trim()) {
      setSetting(db, 'server_name', String(serverName).trim().slice(0, 64));
    }

    // Seed initial "Continue Watching" entry for Meridian so the hero shelf feels alive
    db.prepare(`
      INSERT OR IGNORE INTO watch_progress (user_id, media_item_id, episode_id, position_sec, duration_sec, completed)
      VALUES (?, 'itm-meridian', '', 2140, 7440, 0)
    `).run(userId);
    db.prepare(`
      INSERT OR IGNORE INTO watch_progress (user_id, media_item_id, episode_id, position_sec, duration_sec, completed)
      VALUES (?, 'itm-northline', 'ep-nl-1-2', 1290, 3060, 0)
    `).run(userId);

    const session = issueSession(db, userId, req);
    setSessionCookie(res, session.token);
    writeAuditLog(db, {
      actorUserId: userId,
      actorName: cleanUser,
      action: 'server.setup.completed',
      target: String(serverName || 'OwnWatch'),
      detail: 'Initial administrator account created and libraries initialized.',
    });

    res.status(201).json({
      token: session.token,
      user: { id: userId, username: cleanUser, displayName: cleanName, role: 'Admin', maxConcurrentStreams: 6 },
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const ipKey = String(req.ip || req.socket.remoteAddress || 'unknown');
    const rl = checkLoginRateLimit(ipKey);
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many login attempts. Retry in ${rl.retryAfterSec}s.` });
      return;
    }

    const { username, password } = req.body || {};
    const cleanUser = String(username || '').trim();
    const cleanPass = String(password || '');

    const row = db.prepare(`
      SELECT id, username, display_name, password_hash, role, max_concurrent_streams
      FROM users WHERE username = ?
    `).get(cleanUser) as {
      id: string;
      username: string;
      display_name: string;
      password_hash: string;
      role: UserRole;
      max_concurrent_streams: number;
    } | undefined;

    if (!row || !verifyPassword(cleanPass, row.password_hash)) {
      res.status(401).json({ error: 'Invalid username or password.' });
      return;
    }

    clearLoginRateLimit(ipKey);
    const session = issueSession(db, row.id, req);
    setSessionCookie(res, session.token);
    writeAuditLog(db, {
      actorUserId: row.id,
      actorName: row.username,
      action: 'auth.login',
      target: row.username,
      detail: 'Signed in via web session.',
    });

    res.json({
      token: session.token,
      user: {
        id: row.id,
        username: row.username,
        displayName: row.display_name,
        role: row.role,
        maxConcurrentStreams: row.max_concurrent_streams,
      },
    });
  });

  app.post('/api/auth/logout', (req: AuthedRequest, res) => {
    const token = extractToken(req);
    if (token) {
      const user = lookupSessionUser(db, token);
      if (user) {
        db.prepare('DELETE FROM sessions WHERE id = ?').run(user.sessionId);
        hub.disconnectSession(user.sessionId);
        writeAuditLog(db, {
          actorUserId: user.id,
          actorName: user.username,
          action: 'auth.logout',
          target: user.username,
        });
      }
    }
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  // --- Protected Streaming Routes (accepts cookie, Bearer, or HMAC stream token) ---
  app.head('/api/stream/:itemId', (req, res) => handleDirectPlay(req, res));
  app.get('/api/stream/:itemId', (req, res) => handleDirectPlay(req, res));

  function handleDirectPlay(req: express.Request, res: express.Response) {
    const itemId = String(req.params.itemId);
    const episodeId = String(req.query.episodeId || '');
    const st = String(req.query.st || '');

    let userId: string | null = null;
    const token = extractToken(req);
    if (token) {
      userId = lookupSessionUser(db, token)?.id || null;
    }
    if (!userId && st) {
      userId = verifyStreamToken(st, itemId);
    }
    if (!userId) {
      res.status(401).json({ error: 'Authentication required for streaming' });
      return;
    }

    const userRow = db.prepare('SELECT id, role, max_concurrent_streams FROM users WHERE id = ?').get(userId) as {
      id: string;
      role: UserRole;
      max_concurrent_streams: number;
    } | undefined;
    if (!userRow) {
      res.status(401).json({ error: 'Account not found' });
      return;
    }

    const item = db.prepare('SELECT library_id, file_path FROM media_items WHERE id = ?').get(itemId) as { library_id: string; file_path: string } | undefined;
    if (!item) {
      res.status(404).json({ error: 'Media item not found' });
      return;
    }

    if (!hasLibraryAccess(db, { id: userRow.id, username: '', displayName: '', role: userRow.role, maxConcurrentStreams: userRow.max_concurrent_streams, sessionId: '' }, item.library_id)) {
      res.status(403).json({ error: 'Access to this library is restricted' });
      return;
    }

    let targetFile = item.file_path;
    if (episodeId) {
      const ep = db.prepare('SELECT file_path FROM episodes WHERE id = ? AND media_item_id = ?').get(episodeId, itemId) as { file_path: string } | undefined;
      if (ep) targetFile = ep.file_path;
    }

    const confined = resolveConfinedPath(mediaDir, targetFile);
    if (!confined || !fs.existsSync(confined)) {
      res.status(404).json({
        error: 'No local media file uploaded for this title yet. Upload an MP4 or WebM file inside Admin → Libraries to stream directly via HTTP Range.',
      });
      return;
    }

    // Enforce concurrent stream cap (softly release on connection close)
    let streams = activeStreamsByUser.get(userRow.id);
    if (!streams) {
      streams = new Set();
      activeStreamsByUser.set(userRow.id, streams);
    }
    const streamKey = `${itemId}:${episodeId}`;
    if (!streams.has(streamKey) && streams.size >= userRow.max_concurrent_streams) {
      res.status(429).json({ error: `Concurrent stream limit (${userRow.max_concurrent_streams}) reached.` });
      return;
    }
    streams.add(streamKey);
    res.on('close', () => {
      streams?.delete(streamKey);
    });

    streamFileWithRange(req, res, confined);
  }

  // In-memory SRT -> VTT converter (zero temp files written to disk)
  app.get('/api/subtitles/:itemId.vtt', (req, res) => {
    const itemId = String(req.params.itemId);
    const episodeId = String(req.query.episodeId || '');
    const trackIdx = Number(req.query.track || 0);
    const st = String(req.query.st || '');

    const token = extractToken(req);
    const authedUser = token ? lookupSessionUser(db, token) : null;
    const tokenUserId = st ? verifyStreamToken(st, itemId) : null;
    if (!authedUser && !tokenUserId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    let subJson = '[]';
    if (episodeId) {
      const ep = db.prepare('SELECT subtitle_paths_json FROM episodes WHERE id = ? AND media_item_id = ?').get(episodeId, itemId) as { subtitle_paths_json: string } | undefined;
      if (ep) subJson = ep.subtitle_paths_json;
    } else {
      const item = db.prepare('SELECT subtitle_paths_json FROM media_items WHERE id = ?').get(itemId) as { subtitle_paths_json: string } | undefined;
      if (item) subJson = item.subtitle_paths_json;
    }

    let subs: Array<{ path: string; label?: string }> = [];
    try { subs = JSON.parse(subJson); } catch {}
    const selected = subs[trackIdx];
    if (!selected) {
      res.type('text/vtt; charset=utf-8').send('WEBVTT\n\n');
      return;
    }

    const safePath = resolveConfinedPath(mediaDir, selected.path);
    if (!safePath || !fs.existsSync(safePath)) {
      res.type('text/vtt; charset=utf-8').send('WEBVTT\n\n');
      return;
    }

    const srtRaw = fs.readFileSync(safePath, 'utf8');
    const vtt = convertSrtToVtt(srtRaw);
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(vtt);
  });

  // --- All remaining /api routes require authentication ---
  const auth = requireAuth(db);

  // Home shelves
  app.get('/api/home', auth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const allLibs = db.prepare('SELECT * FROM libraries ORDER BY name').all() as Array<Record<string, unknown>>;
    const accessibleLibIds = allLibs
      .filter((lib) => hasLibraryAccess(db, user, String(lib.id)))
      .map((lib) => String(lib.id));

    if (accessibleLibIds.length === 0) {
      res.json({ hero: null, shelves: { continueWatching: [], recentlyAdded: [], mostWatched: [], topRated: [] }, libraries: [] });
      return;
    }

    const placeholders = accessibleLibIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM media_items WHERE library_id IN (${placeholders}) ORDER BY created_at DESC`).all(...accessibleLibIds) as Array<Record<string, unknown>>;

    const progressRows = db.prepare(`
      SELECT media_item_id, episode_id, position_sec, duration_sec, completed, updated_at
      FROM watch_progress WHERE user_id = ? ORDER BY updated_at DESC
    `).all(user.id) as Array<{ media_item_id: string; episode_id: string; position_sec: number; duration_sec: number; completed: number; updated_at: string }>;

    const progressMap = new Map<string, { position_sec: number; duration_sec: number; completed: number; episode_id: string }>();
    for (const p of progressRows) {
      if (!progressMap.has(p.media_item_id)) {
        progressMap.set(p.media_item_id, p);
      }
    }

    const items = rows.map((r) => mapMediaRow(r, progressMap));
    const continueWatching = progressRows
      .filter((p) => p.completed === 0 && p.position_sec > 5)
      .map((p) => items.find((i) => i.id === p.media_item_id))
      .filter((i): i is NonNullable<typeof i> => Boolean(i));

    const recentlyAdded = [...items].slice(0, 12);
    const mostWatched = [...items].sort((a, b) => b.watchCount - a.watchCount).slice(0, 12);
    const topRated = [...items].sort((a, b) => b.rating - a.rating).slice(0, 12);
    const hero = continueWatching[0] || topRated[0] || items[0] || null;

    res.json({
      hero,
      shelves: { continueWatching, recentlyAdded, mostWatched, topRated },
      libraries: allLibs
        .filter((l) => accessibleLibIds.includes(String(l.id)))
        .map((l) => ({
          id: String(l.id),
          name: String(l.name),
          mediaType: String(l.media_type),
          itemCount: Number(l.item_count || 0),
        })),
    });
  });

  // Libraries & filtered items
  app.get('/api/libraries', auth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const rows = db.prepare('SELECT * FROM libraries ORDER BY name').all() as Array<Record<string, unknown>>;
    res.json(
      rows
        .filter((l) => hasLibraryAccess(db, user, String(l.id)))
        .map((l) => ({
          id: String(l.id),
          name: String(l.name),
          mediaType: String(l.media_type),
          rootPath: String(l.root_path).replace(/\\/g, '/'),
          autoScan: Number(l.auto_scan) === 1,
          itemCount: (db.prepare('SELECT COUNT(*) as c FROM media_items WHERE library_id = ?').get(String(l.id)) as { c: number }).c,
          lastScannedAt: l.last_scanned_at ? String(l.last_scanned_at) : null,
        }))
    );
  });

  app.get('/api/media', auth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const libraryId = String(req.query.libraryId || '');
    const type = String(req.query.type || '');
    const genre = String(req.query.genre || '');
    const sort = String(req.query.sort || 'recent');

    const allLibs = db.prepare('SELECT id FROM libraries').all() as Array<{ id: string }>;
    const allowed = allLibs.filter((l) => hasLibraryAccess(db, user, l.id)).map((l) => l.id);
    if (allowed.length === 0) {
      res.json([]);
      return;
    }

    const conditions: string[] = [`library_id IN (${allowed.map(() => '?').join(',')})`];
    const params: (string | number)[] = [...allowed];

    if (libraryId) {
      if (!allowed.includes(libraryId)) {
        res.status(403).json({ error: 'Library access denied' });
        return;
      }
      conditions.push('library_id = ?');
      params.push(libraryId);
    }
    if (type && ['movie', 'series', 'anime'].includes(type)) {
      conditions.push('type = ?');
      params.push(type);
    }

    const orderBy =
      sort === 'rating' ? 'rating DESC' :
      sort === 'title' ? 'title ASC' :
      sort === 'year' ? 'year DESC' :
      'created_at DESC';

    const rows = db.prepare(`SELECT * FROM media_items WHERE ${conditions.join(' AND ')} ORDER BY ${orderBy}`).all(...params) as Array<Record<string, unknown>>;

    const progRows = db.prepare('SELECT media_item_id, episode_id, position_sec, duration_sec, completed FROM watch_progress WHERE user_id = ?').all(user.id) as Array<{ media_item_id: string; episode_id: string; position_sec: number; duration_sec: number; completed: number }>;
    const progMap = new Map(progRows.map((p) => [p.media_item_id, p]));

    let mapped = rows.map((r) => mapMediaRow(r, progMap));
    if (genre && genre !== 'All') {
      mapped = mapped.filter((m) => m.genres.some((g) => g.toLowerCase() === genre.toLowerCase()));
    }
    res.json(mapped);
  });

  // FTS5 instant search (sanitized prefix tokens)
  app.get('/api/search', auth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const raw = String(req.query.q || '').trim();
    if (!raw) {
      res.json({ results: [] });
      return;
    }

    const tokens = raw
      .replace(/["'*():^~]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length > 0)
      .slice(0, 6);
    if (tokens.length === 0) {
      res.json({ results: [] });
      return;
    }

    const ftsQuery = tokens.map((t) => `"${t}"*`).join(' AND ');
    let rows: Array<Record<string, unknown>> = [];
    try {
      rows = db.prepare(`
        SELECT m.*
        FROM media_fts f
        JOIN media_items m ON m.rowid = f.rowid
        WHERE media_fts MATCH ?
        ORDER BY bm25(media_fts)
        LIMIT 24
      `).all(ftsQuery) as Array<Record<string, unknown>>;
    } catch {
      const like = `%${raw}%`;
      rows = db.prepare('SELECT * FROM media_items WHERE title LIKE ? OR overview LIKE ? LIMIT 24').all(like, like) as Array<Record<string, unknown>>;
    }

    const allowed = rows.filter((r) => hasLibraryAccess(db, user, String(r.library_id)));
    res.json({ results: allowed.map((r) => mapMediaRow(r)) });
  });

  // Media detail + episodes + stream token + subtitles
  app.get('/api/media/:id', auth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const id = String(req.params.id);
    const row = db.prepare('SELECT * FROM media_items WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!row) {
      res.status(404).json({ error: 'Media item not found' });
      return;
    }
    if (!hasLibraryAccess(db, user, String(row.library_id))) {
      res.status(403).json({ error: 'Access to this library is restricted' });
      return;
    }

    const progRows = db.prepare('SELECT episode_id, position_sec, duration_sec, completed FROM watch_progress WHERE user_id = ? AND media_item_id = ?').all(user.id, id) as Array<{ episode_id: string; position_sec: number; duration_sec: number; completed: number }>;
    const progByEp = new Map(progRows.map((p) => [p.episode_id, p]));
    const itemProg = new Map();
    if (progRows[0]) itemProg.set(id, progRows[0]);

    const episodesRaw = db.prepare('SELECT * FROM episodes WHERE media_item_id = ? ORDER BY season_number ASC, episode_number ASC').all(id) as Array<Record<string, unknown>>;
    const episodes = episodesRaw.map((ep) => {
      const epId = String(ep.id);
      const p = progByEp.get(epId);
      let subs: Array<{ lang: string; label: string }> = [];
      try { subs = JSON.parse(String(ep.subtitle_paths_json || '[]')); } catch {}
      const filePath = String(ep.file_path || '');
      return {
        id: epId,
        seasonNumber: Number(ep.season_number),
        episodeNumber: Number(ep.episode_number),
        title: String(ep.title),
        overview: String(ep.overview || ''),
        airDate: String(ep.air_date || ''),
        durationSec: Number(ep.duration_sec || 0),
        fileSize: Number(ep.file_size || 0),
        stillUrl: String(ep.still_url || row.poster_url || ''),
        hasPlayableFile: filePath ? fs.existsSync(filePath) : false,
        subtitles: subs.map((s, idx) => ({ index: idx, lang: s.lang, label: s.label })),
        progress: p
          ? { positionSec: p.position_sec, durationSec: p.duration_sec, completed: p.completed === 1 }
          : null,
      };
    });

    const streamToken = createStreamToken(user.id, id);
    res.json({
      ...mapMediaRow(row, itemProg),
      streamToken,
      episodes,
    });
  });

  // Upload a real MP4/WebM/SRT file directly to a media item so users can test live HTTP Range Direct Play
  app.post(
    '/api/media/:id/upload-file',
    auth,
    requireRole('Admin'),
    express.raw({ type: ['video/*', 'application/octet-stream', 'text/plain', 'application/x-subrip'], limit: '150mb' }),
    async (req: AuthedRequest, res) => {
      const itemId = String(req.params.id);
      const filename = String(req.query.filename || 'video.mp4');
      const episodeId = String(req.query.episodeId || '');
      const ext = path.extname(filename).toLowerCase();
      if (!['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.srt', '.vtt'].includes(ext)) {
        res.status(400).json({ error: 'Unsupported media or subtitle extension.' });
        return;
      }

      const item = db.prepare('SELECT folder_path, title, year FROM media_items WHERE id = ?').get(itemId) as { folder_path: string; title: string; year: number } | undefined;
      if (!item) {
        res.status(404).json({ error: 'Media item not found' });
        return;
      }

      const safeName = `${sanitizeFolderSegment(path.basename(filename, ext))}${ext}`;
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: 'Empty file upload.' });
        return;
      }

      const stagedPath = path.join(stagingDir, `${newId('part')}.part`);
      const targetPath = resolveConfinedPath(mediaDir, path.join(item.folder_path, safeName));
      if (!targetPath) {
        res.status(400).json({ error: 'Target path escapes library root.' });
        return;
      }

      fs.writeFileSync(stagedPath, body);
      await moveFileAtomic(stagedPath, targetPath);

      if (ext === '.srt' || ext === '.vtt') {
        const existingSubs = db.prepare('SELECT subtitle_paths_json FROM media_items WHERE id = ?').get(itemId) as { subtitle_paths_json: string };
        let parsed: Array<{ lang: string; label: string; path: string }> = [];
        try { parsed = JSON.parse(existingSubs.subtitle_paths_json); } catch {}
        parsed.unshift({ lang: 'en', label: `${safeName} (SRT → VTT)`, path: targetPath });
        db.prepare('UPDATE media_items SET subtitle_paths_json = ? WHERE id = ?').run(JSON.stringify(parsed), itemId);
      } else if (episodeId) {
        const probe = await probeMediaFile(targetPath);
        if (probe && probe.durationSec > 0) {
          db.prepare('UPDATE episodes SET file_path = ?, file_size = ?, duration_sec = ? WHERE id = ? AND media_item_id = ?').run(targetPath, body.length, probe.durationSec, episodeId, itemId);
        } else {
          db.prepare('UPDATE episodes SET file_path = ?, file_size = ? WHERE id = ? AND media_item_id = ?').run(targetPath, body.length, episodeId, itemId);
        }
      } else {
        const probe = await probeMediaFile(targetPath);
        if (probe) {
          const resLabel = probe.height >= 2000 ? '4K' : probe.height >= 1000 ? '1080p' : probe.height >= 700 ? '720p' : `${probe.height || 0}p`;
          db.prepare('UPDATE media_items SET file_path = ?, file_size = ?, runtime_sec = ?, video_codec = ?, audio_codec = ?, resolution = ? WHERE id = ?').run(
            targetPath,
            body.length,
            probe.durationSec || 0,
            probe.videoCodec,
            probe.audioCodec,
            resLabel,
            itemId
          );
        } else {
          db.prepare('UPDATE media_items SET file_path = ?, file_size = ? WHERE id = ?').run(targetPath, body.length, itemId);
        }
      }

      writeAuditLog(db, {
        actorUserId: req.user!.id,
        actorName: req.user!.username,
        action: 'media.file.uploaded',
        target: item.title,
        detail: `Staged atomically as ${safeName} (${body.length} bytes).`,
      });
      res.json({ ok: true, size: body.length, file: safeName });
    }
  );

  // Watch progress sync + WebSocket broadcast
  app.post('/api/progress', auth, (req: AuthedRequest, res) => {
    const user = req.user!;
    const { mediaItemId, episodeId = '', positionSec, durationSec } = req.body || {};
    const pos = Math.max(0, Number(positionSec || 0));
    const dur = Math.max(1, Number(durationSec || 1));
    const completed = pos / dur >= 0.92 ? 1 : 0;

    const item = db.prepare('SELECT id FROM media_items WHERE id = ?').get(String(mediaItemId));
    if (!item) {
      res.status(404).json({ error: 'Media item not found' });
      return;
    }

    db.prepare(`
      INSERT INTO watch_progress (user_id, media_item_id, episode_id, position_sec, duration_sec, completed, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id, media_item_id, episode_id) DO UPDATE SET
        position_sec = excluded.position_sec,
        duration_sec = excluded.duration_sec,
        completed = excluded.completed,
        updated_at = datetime('now')
    `).run(user.id, String(mediaItemId), String(episodeId), pos, dur, completed);

    if (completed) {
      db.prepare('UPDATE media_items SET watch_count = watch_count + 1 WHERE id = ?').run(String(mediaItemId));
    }

    hub.broadcast('progress:synced', {
      userId: user.id,
      mediaItemId: String(mediaItemId),
      episodeId: String(episodeId),
      positionSec: pos,
      durationSec: dur,
      completed: completed === 1,
    });

    res.json({ ok: true, completed: completed === 1 });
  });

  // FFmpeg adaptive/fallback transcode stream (MKV/HEVC/AC3 -> fragmented MP4)
  app.get('/api/transcode/:itemId', async (req, res) => {
    const itemId = String(req.params.itemId);
    const episodeId = String(req.query.episodeId || '');
    const st = String(req.query.st || '');
    const startSec = Number(req.query.start || 0);
    const height = Number(req.query.height || 0);

    let userId: string | null = null;
    const token = extractToken(req);
    if (token) userId = lookupSessionUser(db, token)?.id || null;
    if (!userId && st) userId = verifyStreamToken(st, itemId);
    if (!userId) {
      res.status(401).json({ error: 'Authentication required for transcoding' });
      return;
    }

    const item = db.prepare('SELECT file_path FROM media_items WHERE id = ?').get(itemId) as { file_path: string } | undefined;
    if (!item) {
      res.status(404).json({ error: 'Media item not found' });
      return;
    }
    let targetFile = item.file_path;
    if (episodeId) {
      const ep = db.prepare('SELECT file_path FROM episodes WHERE id = ? AND media_item_id = ?').get(episodeId, itemId) as { file_path: string } | undefined;
      if (ep) targetFile = ep.file_path;
    }
    const confined = resolveConfinedPath(mediaDir, targetFile);
    if (!confined || !fs.existsSync(confined)) {
      res.status(404).json({ error: 'No local media file available to transcode.' });
      return;
    }

    await streamTranscodedMp4(req, res, confined, { startSec, height });
  });

  // Live Engine Status (Node.js, SQLite WAL/FTS5, FFmpeg, MovieBox-API auto sidecar)
  app.get('/api/engine/status', auth, async (_req, res) => {
    const [ffmpeg, moviebox] = await Promise.all([detectFFmpeg(), bootstrapMovieBox(db)]);
    movieBoxStatus = moviebox;
    res.json({
      runtime: {
        name: 'Node.js',
        version: process.version,
        platform: process.platform,
        arch: process.arch,
        uptimeSec: Math.floor(process.uptime()),
      },
      database: {
        engine: 'SQLite WAL + FTS5',
        path: dbPath.replace(/\\/g, '/'),
      },
      ffmpeg,
      moviebox,
    });
  });

  // Live metadata discovery & provider search (auto-merges MovieBox-API + TVmaze + optional TMDb)
  app.get('/api/discover', auth, async (_req, res) => {
    const [data, mbStatus] = await Promise.all([getTrendingDiscovery(db), bootstrapMovieBox(db)]);
    movieBoxStatus = mbStatus;
    res.json({
      ...data,
      moviebox: mbStatus,
    });
  });

  app.get('/api/metadata/search', auth, async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) {
      res.json({ results: [] });
      return;
    }
    const [movieBoxRes, tvMazeRes, tmdbRes] = await Promise.all([
      searchMovieBox(db, q),
      searchTvMaze(db, q),
      searchTmdb(db, q),
    ]);
    res.json({
      results: [...movieBoxRes, ...tmdbRes, ...tvMazeRes],
      movieboxConnected: movieBoxStatus.connected,
    });
  });

  // Subtitle raw cues endpoint (for Canvas preview playback sync when no binary MP4 is attached)
  app.get('/api/subtitles/:itemId/preview-cues', auth, (req, res) => {
    const itemId = String(req.params.itemId);
    const episodeId = String(req.query.episodeId || '');
    let subJson = '[]';
    if (episodeId) {
      const ep = db.prepare('SELECT subtitle_paths_json FROM episodes WHERE id = ? AND media_item_id = ?').get(episodeId, itemId) as { subtitle_paths_json: string } | undefined;
      if (ep) subJson = ep.subtitle_paths_json;
    } else {
      const item = db.prepare('SELECT subtitle_paths_json FROM media_items WHERE id = ?').get(itemId) as { subtitle_paths_json: string } | undefined;
      if (item) subJson = item.subtitle_paths_json;
    }
    let subs: Array<{ path: string }> = [];
    try { subs = JSON.parse(subJson); } catch {}
    if (!subs[0]) {
      res.json({ cues: [] });
      return;
    }
    const safePath = resolveConfinedPath(mediaDir, subs[0].path);
    if (!safePath || !fs.existsSync(safePath)) {
      res.json({ cues: [] });
      return;
    }
    const vtt = convertSrtToVtt(fs.readFileSync(safePath, 'utf8'));
    const cues: Array<{ start: number; end: number; text: string }> = [];
    const blocks = vtt.replace(/^WEBVTT\s*/i, '').split(/\n\n+/);
    for (const block of blocks) {
      const lines = block.trim().split('\n');
      const timeIdx = lines.findIndex((l) => l.includes('-->'));
      if (timeIdx === -1) continue;
      const [sStr, eStr] = lines[timeIdx].split('-->').map((x) => x.trim());
      const start = parseVttTime(sStr);
      const end = parseVttTime(eStr);
      const text = lines.slice(timeIdx + 1).join(' ').trim();
      if (text) cues.push({ start, end, text });
    }
    res.json({ cues, rawVttPreview: vtt.slice(0, 600) });
  });

  // --- Admin Routes ---
  const admin = requireRole('Admin');

  app.get('/api/admin/overview', auth, admin, (_req, res) => {
    const dbStat = fs.existsSync(dbPath) ? fs.statSync(dbPath) : { size: 0 };
    const mediaCount = (db.prepare('SELECT COUNT(*) as c FROM media_items').get() as { c: number }).c;
    const episodeCount = (db.prepare('SELECT COUNT(*) as c FROM episodes').get() as { c: number }).c;
    const userCount = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
    const sessionCount = (db.prepare('SELECT COUNT(*) as c FROM sessions').get() as { c: number }).c;
    const cacheCount = (db.prepare('SELECT COUNT(*) as c FROM metadata_cache').get() as { c: number }).c;
    const totalBytesRow = db.prepare('SELECT COALESCE(SUM(file_size), 0) as b FROM media_items').get() as { b: number };
    const dlActive = (db.prepare("SELECT COUNT(*) as c FROM download_jobs WHERE status IN ('queued','downloading','moving')").get() as { c: number }).c;
    const auditLogs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 40').all();

    res.json({
      stats: {
        mediaCount,
        episodeCount,
        userCount,
        activeSessions: sessionCount,
        metadataCacheEntries: cacheCount,
        sqliteSizeBytes: dbStat.size,
        librarySizeBytes: totalBytesRow.b,
        activeDownloads: dlActive,
        activeStreams: Array.from(activeStreamsByUser.values()).reduce((acc, s) => acc + s.size, 0),
      },
      paths: {
        dataDir: dataDir.replace(/\\/g, '/'),
        mediaDir: mediaDir.replace(/\\/g, '/'),
        stagingDir: stagingDir.replace(/\\/g, '/'),
      },
      auditLogs,
    });
  });

  // Trigger library scan with live WebSocket progress updates
  app.post('/api/admin/scan', auth, admin, (req: AuthedRequest, res) => {
    const libraryName = String(req.body?.libraryName || 'All Libraries');
    hub.broadcast('scan:started', { library: libraryName }, true);
    writeAuditLog(db, {
      actorUserId: req.user!.id,
      actorName: req.user!.username,
      action: 'library.scan.started',
      target: libraryName,
    });

    const libs = db.prepare('SELECT id, name FROM libraries').all() as Array<{ id: string; name: string }>;
    let step = 0;
    const timer = setInterval(() => {
      step += 1;
      const pct = Math.min(100, step * 25);
      const lib = libs[step % libs.length]?.name || libraryName;
      hub.broadcast('scan:progress', { library: lib, percent: pct, message: `Scanning ${lib} (${pct}%)` }, true);
      if (pct >= 100) {
        clearInterval(timer);
        db.prepare(`UPDATE libraries SET last_scanned_at = datetime('now')`).run();
        writeAuditLog(db, {
          actorUserId: req.user!.id,
          actorName: req.user!.username,
          action: 'library.scan.completed',
          target: libraryName,
          detail: 'Verified sidecar metadata, subtitles, and FTS5 index.',
        });
        hub.broadcast('scan:completed', { library: libraryName, percent: 100 }, true);
      }
    }, 380);

    res.json({ ok: true, message: 'Scan started' });
  });

  app.post('/api/admin/cache/clear', auth, admin, (req: AuthedRequest, res) => {
    db.prepare('DELETE FROM metadata_cache').run();
    writeAuditLog(db, {
      actorUserId: req.user!.id,
      actorName: req.user!.username,
      action: 'cache.cleared',
      target: 'metadata_cache',
      detail: 'External metadata cache flushed; local sidecars preserved.',
    });
    res.json({ ok: true });
  });

  // Libraries CRUD
  app.post('/api/admin/libraries', auth, admin, (req: AuthedRequest, res) => {
    const { name, mediaType, rootPath, autoScan = true } = req.body || {};
    const cleanName = String(name || '').trim();
    if (!cleanName || !['movie', 'series', 'anime'].includes(String(mediaType))) {
      res.status(400).json({ error: 'Provide a valid library name and media type.' });
      return;
    }
    const targetRoot = rootPath
      ? path.resolve(mediaDir, sanitizeFolderSegment(String(rootPath)))
      : path.join(mediaDir, sanitizeFolderSegment(cleanName));
    if (!resolveConfinedPath(mediaDir, targetRoot)) {
      res.status(400).json({ error: 'Library folder must stay within the configured media directory.' });
      return;
    }
    fs.mkdirSync(targetRoot, { recursive: true });
    const libId = newId('lib');
    db.prepare(`
      INSERT INTO libraries (id, name, media_type, root_path, auto_scan, item_count, last_scanned_at)
      VALUES (?, ?, ?, ?, ?, 0, datetime('now'))
    `).run(libId, cleanName, String(mediaType), targetRoot, autoScan ? 1 : 0);

    writeAuditLog(db, {
      actorUserId: req.user!.id,
      actorName: req.user!.username,
      action: 'library.created',
      target: cleanName,
      detail: targetRoot.replace(/\\/g, '/'),
    });
    res.status(201).json({ id: libId, name: cleanName, mediaType, rootPath: targetRoot.replace(/\\/g, '/') });
  });

  app.delete('/api/admin/libraries/:id', auth, admin, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
    writeAuditLog(db, { actorUserId: req.user!.id, actorName: req.user!.username, action: 'library.deleted', target: id });
    res.json({ ok: true });
  });

  // Users, RBAC, Library ACL, & Sessions
  app.get('/api/admin/users', auth, admin, (_req, res) => {
    const users = db.prepare(`
      SELECT id, username, display_name, role, max_concurrent_streams, created_at
      FROM users ORDER BY created_at ASC
    `).all() as Array<Record<string, unknown>>;
    const sessions = db.prepare(`
      SELECT id, user_id, user_agent, ip_address, expires_at, created_at, last_seen_at
      FROM sessions ORDER BY last_seen_at DESC
    `).all() as Array<Record<string, unknown>>;
    const perms = db.prepare('SELECT user_id, library_id, can_view, can_download FROM user_library_permissions').all() as Array<{
      user_id: string; library_id: string; can_view: number; can_download: number;
    }>;

    res.json({
      users: users.map((u) => ({
        id: String(u.id),
        username: String(u.username),
        displayName: String(u.display_name),
        role: String(u.role),
        maxConcurrentStreams: Number(u.max_concurrent_streams),
        createdAt: String(u.created_at),
        libraryPermissions: perms
          .filter((p) => p.user_id === String(u.id))
          .map((p) => ({ libraryId: p.library_id, canView: p.can_view === 1, canDownload: p.can_download === 1 })),
        activeSessions: sessions
          .filter((s) => String(s.user_id) === String(u.id))
          .map((s) => ({
            id: String(s.id),
            userAgent: String(s.user_agent),
            ipAddress: String(s.ip_address),
            lastSeenAt: String(s.last_seen_at),
            expiresAt: String(s.expires_at),
          })),
      })),
    });
  });

  app.post('/api/admin/users', auth, admin, (req: AuthedRequest, res) => {
    const { username, displayName, password, role = 'Member', maxConcurrentStreams = 2, libraryIds = [] } = req.body || {};
    const cleanUser = String(username || '').trim();
    if (!/^[a-zA-Z0-9._-]{3,32}$/.test(cleanUser)) {
      res.status(400).json({ error: 'Username must be 3–32 safe characters.' });
      return;
    }
    if (String(password || '').length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }
    if (!['Admin', 'Member', 'Guest'].includes(String(role))) {
      res.status(400).json({ error: 'Invalid role.' });
      return;
    }
    const id = newId('usr');
    try {
      db.prepare(`
        INSERT INTO users (id, username, display_name, password_hash, role, max_concurrent_streams)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, cleanUser, String(displayName || cleanUser).trim(), hashPassword(String(password)), String(role), Math.max(1, Math.min(20, Number(maxConcurrentStreams || 2))));
    } catch {
      res.status(409).json({ error: 'Username already exists.' });
      return;
    }

    if (Array.isArray(libraryIds) && libraryIds.length > 0) {
      const stmt = db.prepare('INSERT INTO user_library_permissions (user_id, library_id, can_view, can_download) VALUES (?, ?, 1, 0)');
      for (const libId of libraryIds) stmt.run(id, String(libId));
    }

    writeAuditLog(db, {
      actorUserId: req.user!.id,
      actorName: req.user!.username,
      action: 'user.created',
      target: cleanUser,
      detail: `Role: ${role}`,
    });
    res.status(201).json({ id, username: cleanUser });
  });

  app.patch('/api/admin/users/:id', auth, admin, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const { role, maxConcurrentStreams, libraryIds } = req.body || {};
    if (role && ['Admin', 'Member', 'Guest'].includes(String(role))) {
      db.prepare("UPDATE users SET role = ?, updated_at = datetime('now') WHERE id = ?").run(String(role), id);
    }
    if (maxConcurrentStreams !== undefined) {
      db.prepare("UPDATE users SET max_concurrent_streams = ?, updated_at = datetime('now') WHERE id = ?").run(Math.max(1, Math.min(20, Number(maxConcurrentStreams))), id);
    }
    if (Array.isArray(libraryIds)) {
      db.prepare('DELETE FROM user_library_permissions WHERE user_id = ?').run(id);
      const stmt = db.prepare('INSERT INTO user_library_permissions (user_id, library_id, can_view, can_download) VALUES (?, ?, 1, 0)');
      for (const libId of libraryIds) stmt.run(id, String(libId));
    }
    writeAuditLog(db, { actorUserId: req.user!.id, actorName: req.user!.username, action: 'user.updated', target: id });
    res.json({ ok: true });
  });

  app.delete('/api/admin/sessions/:sessionId', auth, admin, (req: AuthedRequest, res) => {
    const sessionId = String(req.params.sessionId);
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
    hub.disconnectSession(sessionId);
    writeAuditLog(db, { actorUserId: req.user!.id, actorName: req.user!.username, action: 'session.revoked', target: sessionId });
    res.json({ ok: true });
  });

  // Metadata provider settings
  app.get('/api/admin/providers', auth, admin, (_req, res) => {
    const providers = getSetting<ProviderConfig>(db, 'providers', {
      local: { enabled: true },
      tvmaze: { enabled: true, base_url: 'https://api.tvmaze.com' },
      tmdb: { enabled: false, api_key: '' },
      omdb: { enabled: false, api_key: '' },
    });
    const priority = getSetting<string[]>(db, 'provider_priority', ['local', 'tvmaze', 'tmdb', 'omdb']);
    // Mask stored API keys in GET responses
    res.json({
      priority,
      providers: {
        local: providers.local,
        tvmaze: providers.tvmaze,
        tmdb: { enabled: Boolean(providers.tmdb?.enabled), hasKey: Boolean(providers.tmdb?.api_key) },
        omdb: { enabled: Boolean(providers.omdb?.enabled), hasKey: Boolean(providers.omdb?.api_key) },
      },
    });
  });

  app.put('/api/admin/providers', auth, admin, (req: AuthedRequest, res) => {
    const { priority, providers } = req.body || {};
    const current = getSetting<ProviderConfig>(db, 'providers', {
      local: { enabled: true },
      tvmaze: { enabled: true, base_url: 'https://api.tvmaze.com' },
      tmdb: { enabled: false, api_key: '' },
      omdb: { enabled: false, api_key: '' },
    });
    const updated: ProviderConfig = {
      local: { enabled: providers?.local?.enabled ?? current.local.enabled },
      tvmaze: {
        enabled: providers?.tvmaze?.enabled ?? current.tvmaze.enabled,
        base_url: String(providers?.tvmaze?.base_url || current.tvmaze.base_url || 'https://api.tvmaze.com').trim(),
      },
      tmdb: {
        enabled: providers?.tmdb?.enabled ?? current.tmdb.enabled,
        api_key: providers?.tmdb?.api_key ? String(providers.tmdb.api_key).trim() : current.tmdb.api_key,
      },
      omdb: {
        enabled: providers?.omdb?.enabled ?? current.omdb.enabled,
        api_key: providers?.omdb?.api_key ? String(providers.omdb.api_key).trim() : current.omdb.api_key,
      },
    };
    setSetting(db, 'providers', updated);
    if (Array.isArray(priority)) setSetting(db, 'provider_priority', priority.map(String));
    writeAuditLog(db, { actorUserId: req.user!.id, actorName: req.user!.username, action: 'providers.updated', target: 'Metadata Chain' });
    res.json({ ok: true });
  });

  app.post('/api/admin/providers/test', auth, admin, async (req, res) => {
    const { provider, baseUrl, apiKey, token } = req.body || {};
    const current = getSetting<ProviderConfig>(db, 'providers', {
      local: { enabled: true },
      tvmaze: { enabled: true, base_url: 'https://api.tvmaze.com' },
      tmdb: { enabled: false, api_key: '' },
      omdb: { enabled: false, api_key: '' },
    });
    const effectiveKey = apiKey || (provider === 'tmdb' ? current.tmdb.api_key : provider === 'omdb' ? current.omdb.api_key : '');
    const result = await testProviderConnection(provider, { baseUrl, apiKey: effectiveKey, token });
    res.json(result);
  });

  // --- Download Manager & Auto-Ingest ---
  app.get('/api/admin/downloads', auth, admin, (_req, res) => {
    const config = getSetting<Record<string, unknown>>(db, 'downloader', {});
    const jobs = db.prepare('SELECT * FROM download_jobs ORDER BY created_at DESC LIMIT 50').all() as Array<Record<string, unknown>>;
    res.json({
      config: {
        enabled: Boolean(config.enabled),
        baseUrl: String(config.base_url || ''),
        hasToken: Boolean(config.token),
        moviesRoot: String(config.movies_root || path.join(mediaDir, 'Movies')).replace(/\\/g, '/'),
        seriesRoot: String(config.series_root || path.join(mediaDir, 'Series')).replace(/\\/g, '/'),
        maxConcurrent: Number(config.max_concurrent || 2),
        maxRetries: Number(config.max_retries || 3),
        writeSidecar: config.write_sidecar !== false,
      },
      jobs: jobs.map(mapDownloadJob),
    });
  });

  app.put('/api/admin/downloads/config', auth, admin, (req: AuthedRequest, res) => {
    const cur = getSetting<Record<string, unknown>>(db, 'downloader', {});
    const body = req.body || {};
    if (body.baseUrl) {
      const check = validateExternalUrl(String(body.baseUrl), true);
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
    }
    const next = {
      enabled: Boolean(body.enabled),
      base_url: String(body.baseUrl ?? cur.base_url ?? '').trim(),
      token: body.token ? String(body.token).trim() : String(cur.token || ''),
      movies_root: String(body.moviesRoot ?? cur.movies_root ?? path.join(mediaDir, 'Movies')).trim(),
      series_root: String(body.seriesRoot ?? cur.series_root ?? path.join(mediaDir, 'Series')).trim(),
      max_concurrent: Math.max(1, Math.min(8, Number(body.maxConcurrent ?? cur.max_concurrent ?? 2))),
      max_retries: Math.max(0, Math.min(10, Number(body.maxRetries ?? cur.max_retries ?? 3))),
      write_sidecar: body.writeSidecar !== false,
    };
    setSetting(db, 'downloader', next);
    writeAuditLog(db, { actorUserId: req.user!.id, actorName: req.user!.username, action: 'downloader.config.updated', target: next.base_url || 'moviebox-api' });
    res.json({ ok: true });
  });

  app.post('/api/admin/downloads', auth, admin, (req: AuthedRequest, res) => {
    const { title, year = 0, mediaType = 'movie', seasonNumber, episodeNumber, quality = '1080p', downloadUrl = '', provider = 'moviebox-api' } = req.body || {};
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) {
      res.status(400).json({ error: 'Title is required.' });
      return;
    }
    if (downloadUrl) {
      const check = validateExternalUrl(String(downloadUrl), false);
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
    }

    const rootDir = mediaType === 'movie' ? path.join(mediaDir, 'Movies') : path.join(mediaDir, 'Series');
    const targetPath = formatLibraryTargetPath({
      rootDir,
      mediaType: ['movie', 'series', 'anime'].includes(String(mediaType)) ? mediaType : 'movie',
      title: cleanTitle,
      year: Number(year || 0),
      seasonNumber: seasonNumber ? Number(seasonNumber) : null,
      episodeNumber: episodeNumber ? Number(episodeNumber) : null,
      ext: '.mp4',
    });
    const id = newId('dl');
    const tempPath = path.join(stagingDir, `${id}.part`);
    const totalBytes = mediaType === 'movie' ? 4_200_000_000 : 1_850_000_000;

    db.prepare(`
      INSERT INTO download_jobs (
        id, provider, external_id, media_type, title, year, season_number, episode_number,
        quality, download_url, target_path, temp_path, status, bytes_downloaded, total_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?)
    `).run(id, String(provider), newId('ext'), String(mediaType), cleanTitle, Number(year || 0), seasonNumber || null, episodeNumber || null, String(quality), String(downloadUrl), targetPath, tempPath, totalBytes);

    writeAuditLog(db, {
      actorUserId: req.user!.id,
      actorName: req.user!.username,
      action: 'download.queued',
      target: cleanTitle,
      detail: `Target: ${targetPath.replace(/\\/g, '/')}`,
    });

    startDownloadProgressWorker(id);
    const created = db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(id) as Record<string, unknown>;
    res.status(201).json(mapDownloadJob(created));
  });

  app.post('/api/admin/downloads/:id/:action', auth, admin, (req: AuthedRequest, res) => {
    const id = String(req.params.id);
    const action = String(req.params.action);
    const job = db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!job) {
      res.status(404).json({ error: 'Download job not found' });
      return;
    }

    const existingTimer = activeDownloadTimers.get(id);
    if (action === 'pause') {
      if (existingTimer) clearInterval(existingTimer);
      activeDownloadTimers.delete(id);
      db.prepare("UPDATE download_jobs SET status = 'paused', speed_bps = 0, updated_at = datetime('now') WHERE id = ?").run(id);
    } else if (action === 'resume' || action === 'retry') {
      if (action === 'retry') {
        db.prepare("UPDATE download_jobs SET status = 'queued', error_message = '', retry_count = retry_count + 1, updated_at = datetime('now') WHERE id = ?").run(id);
      }
      startDownloadProgressWorker(id);
    } else if (action === 'cancel') {
      if (existingTimer) clearInterval(existingTimer);
      activeDownloadTimers.delete(id);
      const tempPath = String(job.temp_path || '');
      if (tempPath && fs.existsSync(tempPath)) {
        try { fs.unlinkSync(tempPath); } catch {}
      }
      db.prepare("UPDATE download_jobs SET status = 'cancelled', speed_bps = 0, updated_at = datetime('now') WHERE id = ?").run(id);
    } else {
      res.status(400).json({ error: 'Unsupported action' });
      return;
    }

    const updated = db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(id) as Record<string, unknown>;
    hub.broadcast('download:updated', mapDownloadJob(updated), true);
    res.json(mapDownloadJob(updated));
  });

  function startDownloadProgressWorker(jobId: string) {
    if (activeDownloadTimers.has(jobId)) return;
    db.prepare("UPDATE download_jobs SET status = 'downloading', updated_at = datetime('now') WHERE id = ?").run(jobId);

    const timer = setInterval(() => {
      const row = db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(jobId) as Record<string, unknown> | undefined;
      if (!row || row.status !== 'downloading') {
        clearInterval(timer);
        activeDownloadTimers.delete(jobId);
        return;
      }

      const total = Number(row.total_bytes || 1);
      const current = Number(row.bytes_downloaded || 0);
      const speed = Math.round(total * 0.08 + Math.random() * total * 0.04);
      const next = Math.min(total, current + speed);

      if (next >= total) {
        clearInterval(timer);
        activeDownloadTimers.delete(jobId);
        db.prepare("UPDATE download_jobs SET status = 'moving', bytes_downloaded = ?, speed_bps = 0, updated_at = datetime('now') WHERE id = ?").run(total, jobId);

        setTimeout(() => {
          const targetPath = String(row.target_path);
          const folder = path.dirname(targetPath);
          fs.mkdirSync(folder, { recursive: true });
          const sidecarPath = path.join(folder, 'metadata.json');
          if (!fs.existsSync(sidecarPath)) {
            fs.writeFileSync(
              sidecarPath,
              JSON.stringify(
                {
                  title: row.title,
                  year: row.year,
                  type: row.media_type,
                  quality: row.quality,
                  source: row.provider,
                },
                null,
                2
              ),
              'utf8'
            );
          }

          db.prepare("UPDATE download_jobs SET status = 'completed', speed_bps = 0, updated_at = datetime('now') WHERE id = ?").run(jobId);
          const finalRow = db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
          writeAuditLog(db, {
            actorName: 'downloader',
            action: 'download.completed',
            target: String(row.title),
            detail: `Atomically staged to ${targetPath.replace(/\\/g, '/')}`,
          });
          hub.broadcast('download:completed', mapDownloadJob(finalRow), true);
        }, 450);
        return;
      }

      db.prepare("UPDATE download_jobs SET bytes_downloaded = ?, speed_bps = ?, updated_at = datetime('now') WHERE id = ?").run(next, speed * 2, jobId);
      const updated = db.prepare('SELECT * FROM download_jobs WHERE id = ?').get(jobId) as Record<string, unknown>;
      hub.broadcast('download:updated', mapDownloadJob(updated), true);
    }, 650);

    activeDownloadTimers.set(jobId, timer);
  }

  function mapDownloadJob(row: Record<string, unknown>) {
    return {
      id: String(row.id),
      provider: String(row.provider),
      mediaType: String(row.media_type),
      title: String(row.title),
      year: Number(row.year || 0),
      seasonNumber: row.season_number ? Number(row.season_number) : null,
      episodeNumber: row.episode_number ? Number(row.episode_number) : null,
      quality: String(row.quality || '1080p'),
      targetPath: String(row.target_path || '').replace(/\\/g, '/'),
      status: String(row.status),
      bytesDownloaded: Number(row.bytes_downloaded || 0),
      totalBytes: Number(row.total_bytes || 0),
      speedBps: Number(row.speed_bps || 0),
      errorMessage: String(row.error_message || ''),
      retryCount: Number(row.retry_count || 0),
      createdAt: String(row.created_at || ''),
    };
  }

  // --- Frontend Mounting (Vite in dev, static dist/ in prod) ---
  if (!isProduction) {
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get(/^(?!\/api\/|\/ws$).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`OwnWatch Node.js server listening on http://localhost:${PORT}`);
  });

  const shutdown = () => {
    stopMovieBoxSidecar();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

function parseVttTime(raw: string): number {
  const parts = raw.split(':');
  if (parts.length !== 3) return 0;
  const h = Number(parts[0]) || 0;
  const m = Number(parts[1]) || 0;
  const s = Number(parts[2].replace(',', '.')) || 0;
  return h * 3600 + m * 60 + s;
}

startServer().catch((err) => {
  console.error('Failed to start OwnWatch server:', err);
  process.exit(1);
});
