package db

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"

	_ "modernc.org/sqlite"
)

// Store wraps tuned SQLite read/write connection pools in WAL mode with FTS5.
type Store struct {
	Write *sql.DB
	Read  *sql.DB
	Path  string
}

func Open(dbPath string) (*Store, error) {
	cleaned := filepath.Clean(dbPath)
	if err := os.MkdirAll(filepath.Dir(cleaned), 0o750); err != nil {
		return nil, err
	}

	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=cache_size(-32000)", filepath.ToSlash(cleaned))

	writeDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	writeDB.SetMaxOpenConns(1) // Serialize SQLite writers to prevent SQLITE_BUSY

	readDB, err := sql.Open("sqlite", dsn)
	if err != nil {
		_ = writeDB.Close()
		return nil, err
	}
	readDB.SetMaxOpenConns(8)

	s := &Store{Write: writeDB, Read: readDB, Path: cleaned}
	if err := s.migrate(); err != nil {
		_ = s.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error {
	_ = s.Read.Close()
	return s.Write.Close()
}

func (s *Store) migrate() error {
	schema := `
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
	csrf_token TEXT NOT NULL DEFAULT '',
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
	folder_path TEXT NOT NULL UNIQUE,
	file_path TEXT NOT NULL DEFAULT '',
	overview TEXT NOT NULL DEFAULT '',
	genres_json TEXT NOT NULL DEFAULT '[]',
	rating REAL NOT NULL DEFAULT 0,
	runtime_sec INTEGER NOT NULL DEFAULT 0,
	file_size INTEGER NOT NULL DEFAULT 0,
	poster_webp TEXT NOT NULL DEFAULT '',
	backdrop_webp TEXT NOT NULL DEFAULT '',
	blurhash TEXT NOT NULL DEFAULT '',
	external_ids TEXT NOT NULL DEFAULT '{}',
	metadata_source TEXT NOT NULL DEFAULT 'local',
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
	file_path TEXT NOT NULL UNIQUE,
	duration_sec INTEGER NOT NULL DEFAULT 0,
	file_size INTEGER NOT NULL DEFAULT 0,
	subtitle_paths TEXT NOT NULL DEFAULT '[]',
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
	media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'series', 'anime')),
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
	title,
	overview,
	genres,
	content='media_items',
	content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS media_items_ai AFTER INSERT ON media_items BEGIN
	INSERT INTO media_fts(rowid, title, overview, genres)
	VALUES (new.rowid, new.title, new.overview, new.genres_json);
END;

CREATE TRIGGER IF NOT EXISTS media_items_ad AFTER DELETE ON media_items BEGIN
	INSERT INTO media_fts(media_fts, rowid, title, overview, genres)
	VALUES ('delete', old.rowid, old.title, old.overview, old.genres_json);
END;

CREATE TRIGGER IF NOT EXISTS media_items_au AFTER UPDATE ON media_items BEGIN
	INSERT INTO media_fts(media_fts, rowid, title, overview, genres)
	VALUES ('delete', old.rowid, old.title, old.overview, old.genres_json);
	INSERT INTO media_fts(rowid, title, overview, genres)
	VALUES (new.rowid, new.title, new.overview, new.genres_json);
END;
`
	_, err := s.Write.Exec(schema)
	return err
}

func (s *Store) Audit(actorID, actorName, action, target, detail, level string) {
	if actorName == "" {
		actorName = "system"
	}
	if level == "" {
		level = "info"
	}
	_, _ = s.Write.Exec(`
		INSERT INTO audit_logs (actor_user_id, actor_name, action, target, detail, level)
		VALUES (?, ?, ?, ?, ?, ?)`,
		actorID, actorName, action, target, detail, level,
	)
}
