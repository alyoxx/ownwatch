import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type UserRole = 'Admin' | 'Member' | 'Guest';

export interface DbContext {
  db: DatabaseSync;
  dataDir: string;
  mediaDir: string;
  stagingDir: string;
  dbPath: string;
}

export function initDatabase(baseDataDir?: string): DbContext {
  const dataDir = path.resolve(baseDataDir || process.env.OWNWATCH_DATA_DIR || path.join(process.cwd(), 'data'));
  const mediaDir = path.join(dataDir, 'media');
  const stagingDir = path.join(dataDir, 'staging');
  const dbPath = path.join(dataDir, 'ownwatch.db');

  fs.mkdirSync(path.join(mediaDir, 'Movies'), { recursive: true });
  fs.mkdirSync(path.join(mediaDir, 'Series'), { recursive: true });
  fs.mkdirSync(path.join(mediaDir, 'Anime'), { recursive: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);

  runMigrations(db);
  seedInitialCatalog(db, mediaDir);

  return { db, dataDir, mediaDir, stagingDir, dbPath };
}

function runMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('Admin', 'Member', 'Guest')) DEFAULT 'Member',
      max_concurrent_streams INTEGER NOT NULL DEFAULT 3,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      user_agent TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS libraries (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'series', 'anime')),
      root_path TEXT NOT NULL UNIQUE,
      auto_scan INTEGER NOT NULL DEFAULT 1,
      item_count INTEGER NOT NULL DEFAULT 0,
      last_scanned_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS user_library_permissions (
      user_id TEXT NOT NULL,
      library_id TEXT NOT NULL,
      can_view INTEGER NOT NULL DEFAULT 1,
      can_download INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, library_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS media_items (
      id TEXT PRIMARY KEY,
      library_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('movie', 'series', 'anime')),
      title TEXT NOT NULL,
      year INTEGER NOT NULL DEFAULT 0,
      folder_path TEXT NOT NULL,
      file_path TEXT NOT NULL DEFAULT '',
      overview TEXT NOT NULL DEFAULT '',
      genres_json TEXT NOT NULL DEFAULT '[]',
      director TEXT NOT NULL DEFAULT '',
      cast_json TEXT NOT NULL DEFAULT '[]',
      rating REAL NOT NULL DEFAULT 0,
      runtime_sec INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER NOT NULL DEFAULT 0,
      video_codec TEXT NOT NULL DEFAULT 'H.264',
      audio_codec TEXT NOT NULL DEFAULT 'AAC 5.1',
      resolution TEXT NOT NULL DEFAULT '1080p',
      poster_url TEXT NOT NULL DEFAULT '',
      backdrop_url TEXT NOT NULL DEFAULT '',
      blurhash TEXT NOT NULL DEFAULT 'L6Pj0^jE.AyE_3t7t7R**0o#DgR4',
      accent_color TEXT NOT NULL DEFAULT '#1a2333',
      external_ids_json TEXT NOT NULL DEFAULT '{}',
      metadata_source TEXT NOT NULL DEFAULT 'local',
      subtitle_paths_json TEXT NOT NULL DEFAULT '[]',
      watch_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS episodes (
      id TEXT PRIMARY KEY,
      media_item_id TEXT NOT NULL,
      season_number INTEGER NOT NULL,
      episode_number INTEGER NOT NULL,
      title TEXT NOT NULL,
      overview TEXT NOT NULL DEFAULT '',
      air_date TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL DEFAULT '',
      duration_sec INTEGER NOT NULL DEFAULT 2700,
      file_size INTEGER NOT NULL DEFAULT 0,
      subtitle_paths_json TEXT NOT NULL DEFAULT '[]',
      still_url TEXT NOT NULL DEFAULT '',
      UNIQUE (media_item_id, season_number, episode_number),
      FOREIGN KEY (media_item_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS watch_progress (
      user_id TEXT NOT NULL,
      media_item_id TEXT NOT NULL,
      episode_id TEXT NOT NULL DEFAULT '',
      position_sec REAL NOT NULL DEFAULT 0,
      duration_sec REAL NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, media_item_id, episode_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (media_item_id) REFERENCES media_items(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS download_jobs (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL DEFAULT 'moviebox-api',
      external_id TEXT NOT NULL DEFAULT '',
      media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'series', 'anime')) DEFAULT 'movie',
      title TEXT NOT NULL,
      year INTEGER NOT NULL DEFAULT 0,
      season_number INTEGER,
      episode_number INTEGER,
      quality TEXT NOT NULL DEFAULT '1080p',
      download_url TEXT NOT NULL DEFAULT '',
      subtitle_urls_json TEXT NOT NULL DEFAULT '[]',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      target_path TEXT NOT NULL DEFAULT '',
      temp_path TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('queued', 'downloading', 'paused', 'moving', 'completed', 'failed', 'cancelled')) DEFAULT 'queued',
      bytes_downloaded INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      speed_bps INTEGER NOT NULL DEFAULT 0,
      error_message TEXT NOT NULL DEFAULT '',
      retry_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS metadata_cache (
      cache_key TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor_user_id TEXT,
      actor_name TEXT NOT NULL DEFAULT 'system',
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL CHECK (level IN ('info', 'warn', 'error')) DEFAULT 'info',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS media_fts USING fts5(
      item_id UNINDEXED,
      title,
      overview,
      genres,
      director,
      content='media_items',
      content_rowid='rowid'
    );
  `);

  // Keep FTS5 synchronized via triggers. Rebuild idempotently only if missing.
  const triggerCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='media_items_ai'").get();
  if (!triggerCheck) {
    db.exec(`
      CREATE TRIGGER media_items_ai AFTER INSERT ON media_items BEGIN
        INSERT INTO media_fts(rowid, item_id, title, overview, genres, director)
        VALUES (new.rowid, new.id, new.title, new.overview, new.genres_json, new.director);
      END;
      CREATE TRIGGER media_items_ad AFTER DELETE ON media_items BEGIN
        INSERT INTO media_fts(media_fts, rowid, item_id, title, overview, genres, director)
        VALUES('delete', old.rowid, old.id, old.title, old.overview, old.genres_json, old.director);
      END;
      CREATE TRIGGER media_items_au AFTER UPDATE ON media_items BEGIN
        INSERT INTO media_fts(media_fts, rowid, item_id, title, overview, genres, director)
        VALUES('delete', old.rowid, old.id, old.title, old.overview, old.genres_json, old.director);
        INSERT INTO media_fts(rowid, item_id, title, overview, genres, director)
        VALUES (new.rowid, new.id, new.title, new.overview, new.genres_json, new.director);
      END;
    `);
  }

  // Default settings
  const defaultSettings: Record<string, unknown> = {
    server_name: 'OwnWatch',
    scan_interval_sec: 300,
    provider_priority: ['local', 'tvmaze', 'tmdb', 'omdb'],
    providers: {
      local: { enabled: true },
      tvmaze: { enabled: true, base_url: 'https://api.tvmaze.com' },
      tmdb: { enabled: false, api_key: '' },
      omdb: { enabled: false, api_key: '' },
    },
    downloader: {
      enabled: true,
      base_url: 'http://127.0.0.1:8000',
      token: '',
      movies_root: '',
      series_root: '',
      max_concurrent: 2,
      max_retries: 3,
      write_sidecar: true,
    },
  };

  const insertSetting = db.prepare(`INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)`);
  for (const [k, v] of Object.entries(defaultSettings)) {
    insertSetting.run(k, JSON.stringify(v));
  }
}

function writeSampleSidecarAndSrt(
  folderPath: string,
  baseFileName: string,
  metadata: Record<string, unknown>,
  srtContent: string
): string {
  fs.mkdirSync(folderPath, { recursive: true });
  const metaPath = path.join(folderPath, 'metadata.json');
  if (!fs.existsSync(metaPath)) {
    fs.writeFileSync(metaPath, JSON.stringify(metadata, null, 2), 'utf8');
  }
  const srtPath = path.join(folderPath, `${baseFileName}.en.srt`);
  if (!fs.existsSync(srtPath)) {
    fs.writeFileSync(srtPath, srtContent, 'utf8');
  }
  return srtPath;
}

function seedInitialCatalog(db: DatabaseSync, mediaDir: string): void {
  const libCount = db.prepare('SELECT COUNT(*) as c FROM libraries').get() as { c: number };
  if (libCount.c > 0) return;

  const moviesRoot = path.join(mediaDir, 'Movies');
  const seriesRoot = path.join(mediaDir, 'Series');
  const animeRoot = path.join(mediaDir, 'Anime');

  const insertLib = db.prepare(`
    INSERT INTO libraries (id, name, media_type, root_path, auto_scan, item_count, last_scanned_at)
    VALUES (?, ?, ?, ?, 1, ?, datetime('now'))
  `);
  insertLib.run('lib-movies', 'Movies', 'movie', moviesRoot, 2);
  insertLib.run('lib-series', 'Series', 'series', seriesRoot, 2);
  insertLib.run('lib-anime', 'Anime', 'anime', animeRoot, 1);

  const insertMedia = db.prepare(`
    INSERT INTO media_items (
      id, library_id, type, title, year, folder_path, file_path, overview,
      genres_json, director, cast_json, rating, runtime_sec, file_size,
      video_codec, audio_codec, resolution, poster_url, backdrop_url,
      blurhash, accent_color, external_ids_json, metadata_source,
      subtitle_paths_json, watch_count, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', ?))
  `);

  const meridianDir = path.join(moviesRoot, 'Meridian (2026)');
  const meridianSrt = writeSampleSidecarAndSrt(
    meridianDir,
    'Meridian (2026)',
    {
      title: 'Meridian',
      year: 2026,
      type: 'movie',
      director: 'Henrik Solberg',
      rating: 8.7,
      overview: 'An acoustic engineer stationed at a remote North Atlantic observatory detects a repeating harmonic signature beneath the continental shelf, forcing her to choose between reporting an impossible discovery and protecting the island that built it.',
    },
    `1
00:00:01,000 --> 00:00:05,200
Tide station four reporting steady swell at two point eight meters.

2
00:00:06,000 --> 00:00:10,500
Wait—look at the low-frequency hydrophone trace on channel three.

3
00:00:11,400 --> 00:00:16,200
That isn't drift ice. It repeats every nineteen seconds, exact to the millisecond.

4
00:00:17,000 --> 00:00:22,400
Keep the recorder running. Do not patch this through to Reykjavik yet.

5
00:00:23,500 --> 00:00:28,000
If the shelf is answering back, we only get one first night here.
`
  );

  insertMedia.run(
    'itm-meridian',
    'lib-movies',
    'movie',
    'Meridian',
    2026,
    meridianDir,
    path.join(meridianDir, 'Meridian (2026).mp4'),
    'An acoustic engineer stationed at a remote North Atlantic observatory detects a repeating harmonic signature beneath the continental shelf, forcing her to choose between reporting an impossible discovery and protecting the island that built it.',
    JSON.stringify(['Science Fiction', 'Mystery', 'Drama']),
    'Henrik Solberg',
    JSON.stringify(['Maren Lind', 'David Okafor', 'Tomas Halvorsen']),
    8.7,
    7440,
    8420541200,
    'HEVC 10-bit',
    'AAC 5.1',
    '4K Dolby',
    '/src/assets/images/poster_meridian_1798068749318.jpg',
    '/src/assets/images/hero_meridian_1798068748185.jpg',
    'L24oI{Rj4mWB~qt7M{Rj4mWBRjWB',
    '#152130',
    JSON.stringify({ local: 'meridian-2026', tmdb: '912044', imdb: 'tt28401920' }),
    'local',
    JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: meridianSrt }]),
    14,
    '-1 days'
  );

  const harborDir = path.join(moviesRoot, 'Glass Harbor (2024)');
  const harborSrt = writeSampleSidecarAndSrt(
    harborDir,
    'Glass Harbor (2024)',
    {
      title: 'Glass Harbor',
      year: 2024,
      type: 'movie',
      director: 'Claire Moreau',
      rating: 8.2,
      overview: 'When an insurance surveyor arrives in a rain-drenched fishing port to close an abandoned salvage claim, he uncovers a twenty-year pact binding the dockworkers, the harbor master, and the missing vessel.',
    },
    `1
00:00:01,500 --> 00:00:05,800
The ledger shows the trawler cleared the breakwater at midnight.

2
00:00:06,600 --> 00:00:11,200
Funny thing about coastal fog—everyone remembers the bell, nobody remembers the boat.

3
00:00:12,500 --> 00:00:17,000
Leave the file closed in the morning, Mr. Moreau. You'll sleep better on the mainland.
`
  );

  insertMedia.run(
    'itm-glass-harbor',
    'lib-movies',
    'movie',
    'Glass Harbor',
    2024,
    harborDir,
    path.join(harborDir, 'Glass Harbor (2024).mp4'),
    'When an insurance surveyor arrives in a rain-drenched fishing port to close an abandoned salvage claim, he uncovers a twenty-year pact binding the dockworkers, the harbor master, and the missing vessel.',
    JSON.stringify(['Noir', 'Thriller']),
    'Claire Moreau',
    JSON.stringify(['Jean-Luc Perrin', 'Hannah Brooks', 'Soren Berg']),
    8.2,
    6780,
    5192340000,
    'H.264',
    'AAC Stereo',
    '1080p',
    '/src/assets/images/poster_glass_harbor_1798068749568.jpg',
    '/src/assets/images/poster_glass_harbor_1798068749568.jpg',
    'L13xV*t700WB~qxu9FRj00ofofay',
    '#1b1914',
    JSON.stringify({ local: 'glass-harbor-2024', imdb: 'tt19842102' }),
    'local',
    JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: harborSrt }]),
    9,
    '-4 days'
  );

  const northlineDir = path.join(seriesRoot, 'Northline');
  const northlineSrt = writeSampleSidecarAndSrt(
    path.join(northlineDir, 'Season 01'),
    'Northline - S01E01',
    {
      title: 'Northline',
      year: 2025,
      type: 'series',
      director: 'Ingrid Nystrom',
      rating: 9.0,
      overview: 'Across the last overnight rail corridor above the Arctic Circle, a winter storm isolates twelve passengers carrying incompatible accounts of a derailment twelve years earlier.',
    },
    `1
00:00:01,000 --> 00:00:04,800
Next stop: Narvik Viaduct. Expected delay forty-five minutes.

2
00:00:05,700 --> 00:00:10,200
We haven't held a train on this bridge since the winter of twenty-thirteen.

3
00:00:11,000 --> 00:00:15,500
Check the manifest again. Car four should be completely empty.
`
  );

  insertMedia.run(
    'itm-northline',
    'lib-series',
    'series',
    'Northline',
    2025,
    northlineDir,
    '',
    'Across the last overnight rail corridor above the Arctic Circle, a winter storm isolates twelve passengers carrying incompatible accounts of a derailment twelve years earlier.',
    JSON.stringify(['Drama', 'Mystery', 'Nordic Noir']),
    'Ingrid Nystrom',
    JSON.stringify(['Astrid Holm', 'Mikkel Larsen', 'Klara Novak']),
    9.0,
    3120,
    18900210000,
    'HEVC 10-bit',
    'AAC 5.1',
    '4K SDR',
    '/src/assets/images/poster_northline_1798068749358.jpg',
    '/src/assets/images/poster_northline_1798068749358.jpg',
    'L24{l@9F00j[00ayM{of~qWB-;of',
    '#101c2d',
    JSON.stringify({ local: 'northline-2025', tvmaze: '68412' }),
    'tvmaze',
    JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: northlineSrt }]),
    21,
    '-2 days'
  );

  const orbitalDir = path.join(seriesRoot, 'Orbital Drift');
  const orbitalSrt = writeSampleSidecarAndSrt(
    path.join(orbitalDir, 'Season 01'),
    'Orbital Drift - S01E01',
    {
      title: 'Orbital Drift',
      year: 2026,
      type: 'series',
      director: 'Kenji Takahashi',
      rating: 8.8,
      overview: 'When an international microgravity station loses its primary uplink, four flight engineers must ration oxygen, orbital fuel, and trust while navigating a silent cascade of software regressions.',
    },
    `1
00:00:00,800 --> 00:00:04,900
Telemetry lost on ground station pass forty-two. Switching to inertial hold.

2
00:00:05,800 --> 00:00:10,400
Our apogee dropped three kilometers in the last orbit. That isn't atmospheric drag.

3
00:00:11,200 --> 00:00:15,600
Open the aft truss camera. Someone fired a cold-gas thruster from manual mode.
`
  );

  insertMedia.run(
    'itm-orbital-drift',
    'lib-series',
    'series',
    'Orbital Drift',
    2026,
    orbitalDir,
    '',
    'When an international microgravity station loses its primary uplink, four flight engineers must ration oxygen, orbital fuel, and trust while navigating a silent cascade of software regressions.',
    JSON.stringify(['Science Fiction', 'Survival']),
    'Kenji Takahashi',
    JSON.stringify(['Hana Sato', 'Lucas Meyer', 'Priya Nair']),
    8.8,
    2940,
    14420000000,
    'HEVC 10-bit',
    'AAC 5.1',
    '4K Dolby',
    '/src/assets/images/poster_orbital_drift_1798068749410.jpg',
    '/src/assets/images/poster_orbital_drift_1798068749410.jpg',
    'L02iQ7004n?b~qxuM{M{00Rj?bM{',
    '#0d1522',
    JSON.stringify({ local: 'orbital-drift-2026', tvmaze: '71904', tmdb: '241890' }),
    'tvmaze',
    JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: orbitalSrt }]),
    17,
    '-3 days'
  );

  const groveDir = path.join(animeRoot, 'Silent Grove');
  const groveSrt = writeSampleSidecarAndSrt(
    path.join(groveDir, 'Season 01'),
    'Silent Grove - S01E01',
    {
      title: 'Silent Grove',
      year: 2025,
      type: 'anime',
      director: 'Aoi Watanabe',
      rating: 9.1,
      overview: 'A young botanical archivist travels between high-mountain cedar sanctuaries documenting seasonal echoes left behind by vanished timber villages.',
    },
    `1
00:00:01,200 --> 00:00:05,500
Every cedar ring keeps the weather of the century it survived.

2
00:00:06,400 --> 00:00:11,000
Listen closely after the mist clears—the stone path still hums with footsteps.
`
  );

  insertMedia.run(
    'itm-silent-grove',
    'lib-anime',
    'anime',
    'Silent Grove',
    2025,
    groveDir,
    '',
    'A young botanical archivist travels between high-mountain cedar sanctuaries documenting seasonal echoes left behind by vanished timber villages.',
    JSON.stringify(['Animation', 'Drama', 'Nature']),
    'Aoi Watanabe',
    JSON.stringify(['Mei Suzuki', 'Ren Kurosawa']),
    9.1,
    1440,
    4200100000,
    'HEVC 10-bit',
    'FLAC Stereo',
    '1080p',
    '/src/assets/images/poster_silent_grove_1798068750039.jpg',
    '/src/assets/images/poster_silent_grove_1798068750039.jpg',
    'L48_a=WB00of~qt7IUof-;ayRjWB',
    '#141f18',
    JSON.stringify({ local: 'silent-grove-2025', tvmaze: '70233' }),
    'tvmaze',
    JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: groveSrt }]),
    12,
    '-5 days'
  );

  // Seed episodes
  const insertEp = db.prepare(`
    INSERT INTO episodes (
      id, media_item_id, season_number, episode_number, title, overview,
      air_date, file_path, duration_sec, file_size, subtitle_paths_json, still_url
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const northlineEps = [
    [1, 1, 'Milepost Zero', 'A whiteout halts the overnight sleeper high above the fjord as a locked cargo manifest surfaces.', '2025-11-04', 3180],
    [1, 2, 'White Noise', 'Passengers compare conflicting memories of the 2013 bridge inspection while radio power fades.', '2025-11-11', 3060],
    [1, 3, 'Dead Signal', 'The conductor discovers a spliced junction cable linking the sleeper car directly to the cab.', '2025-11-18', 3240],
    [1, 4, 'Cold Coupling', 'An engineer ventures onto the catwalk during peak gusts to inspect the auxiliary brake line.', '2025-11-25', 3120],
    [2, 1, 'Thaw', 'Four months after the rescue, an inquiry summons the surviving passengers back to Bergen.', '2026-02-02', 3300],
    [2, 2, 'The Second Timetable', 'Archived dispatch logs reveal a ghost freight run scheduled thirty minutes before impact.', '2026-02-09', 3190],
  ] as const;
  for (const [s, e, title, ov, date, dur] of northlineEps) {
    insertEp.run(
      `ep-nl-${s}-${e}`,
      'itm-northline',
      s,
      e,
      title,
      ov,
      date,
      path.join(northlineDir, `Season ${String(s).padStart(2, '0')}`, `Northline - S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}.mkv`),
      dur,
      3150035000,
      JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: northlineSrt }]),
      '/src/assets/images/poster_northline_1798068749358.jpg'
    );
  }

  const orbitalEps = [
    [1, 1, 'Inertial Hold', 'Ground contact drops mid-burn, forcing the crew to verify their trajectory with star trackers.', '2026-01-12', 2940],
    [1, 2, 'Apogee', 'A tiny discrepancy in attitude thrusters points to an undocumented firmware patch.', '2026-01-19', 2880],
    [1, 3, 'Dark Side Pass', 'Working inside Earth’s shadow window, two engineers trace the relay loop outside the airlock.', '2026-01-26', 3010],
    [1, 4, 'Perigee', 'Oxygen scrubbers strain as the station dips into a thin geomagnetic storm corridor.', '2026-02-02', 2950],
  ] as const;
  for (const [s, e, title, ov, date, dur] of orbitalEps) {
    insertEp.run(
      `ep-od-${s}-${e}`,
      'itm-orbital-drift',
      s,
      e,
      title,
      ov,
      date,
      path.join(orbitalDir, `Season ${String(s).padStart(2, '0')}`, `Orbital Drift - S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}.mkv`),
      dur,
      3605000000,
      JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: orbitalSrt }]),
      '/src/assets/images/poster_orbital_drift_1798068749410.jpg'
    );
  }

  const groveEps = [
    [1, 1, 'First Fog', 'A courier arrives at the ridge monastery carrying a brass core sampler and an unsigned map.', '2025-09-08', 1440],
    [1, 2, 'Cedar Ring', 'Beneath the southern slope, moss hides stone markers dated fifty years before the village chart.', '2025-09-15', 1420],
    [1, 3, 'Rain Ledger', 'A caretaker teaches the archivist how to read watermarks across dried cypress slats.', '2025-09-22', 1460],
  ] as const;
  for (const [s, e, title, ov, date, dur] of groveEps) {
    insertEp.run(
      `ep-sg-${s}-${e}`,
      'itm-silent-grove',
      s,
      e,
      title,
      ov,
      date,
      path.join(groveDir, `Season ${String(s).padStart(2, '0')}`, `Silent Grove - S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}.mkv`),
      dur,
      1400033000,
      JSON.stringify([{ lang: 'en', label: 'English (SRT → VTT)', path: groveSrt }]),
      '/src/assets/images/poster_silent_grove_1798068750039.jpg'
    );
  }

  // Initial audit entry
  db.prepare(`
    INSERT INTO audit_logs (actor_name, action, target, detail, level)
    VALUES ('system', 'library.scan.completed', 'All Libraries', 'Indexed 5 titles, 13 episodes, and local sidecar metadata into FTS5.', 'info')
  `).run();

  // Seed one completed and one paused download job so the Downloads admin view shows realistic state
  db.prepare(`
    INSERT INTO download_jobs (
      id, provider, external_id, media_type, title, year, quality, target_path, temp_path,
      status, bytes_downloaded, total_bytes, speed_bps, error_message, retry_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'dl-seed-1',
    'moviebox-api',
    'mb-44019',
    'movie',
    'Meridian',
    2026,
    '4K Dolby',
    path.join(moviesRoot, 'Meridian (2026)', 'Meridian (2026).mp4'),
    '',
    'completed',
    8420541200,
    8420541200,
    0,
    '',
    0
  );
}

export function writeAuditLog(
  db: DatabaseSync,
  entry: { actorUserId?: string | null; actorName?: string; action: string; target?: string; detail?: string; level?: 'info' | 'warn' | 'error' }
): void {
  db.prepare(`
    INSERT INTO audit_logs (actor_user_id, actor_name, action, target, detail, level)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    entry.actorUserId ?? null,
    entry.actorName || 'system',
    entry.action,
    entry.target || '',
    entry.detail || '',
    entry.level || 'info'
  );
}

export function getSetting<T>(db: DatabaseSync, key: string, fallback: T): T {
  const row = db.prepare('SELECT value_json FROM settings WHERE key = ?').get(key) as { value_json: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

export function setSetting(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare(`
    INSERT INTO settings (key, value_json, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = datetime('now')
  `).run(key, JSON.stringify(value));
}

export function newId(prefix: string): string {
  return `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
}
