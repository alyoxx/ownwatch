package ingest

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/ownwatch/ownwatch/internal/db"
)

var (
	videoExts = map[string]bool{".mp4": true, ".m4v": true, ".mkv": true, ".webm": true, ".mov": true}
	epRegex   = regexp.MustCompile(`(?i)[sS](\d{1,2})[eE](\d{1,3})`)
	yearRegex = regexp.MustCompile(`\((\d{4})\)`)
)

type EventBroadcaster interface {
	Broadcast(eventType string, payload map[string]any, adminOnly bool)
}

type Enricher interface {
	EnrichFolder(ctx context.Context, folderPath, mediaType, title string, year int) (overview string, rating float64, source string)
}

type Scanner struct {
	store     *db.Store
	mediaRoot string
	hub       EventBroadcaster
	enricher  Enricher
}

func NewScanner(store *db.Store, mediaRoot string, hub EventBroadcaster, enricher Enricher) *Scanner {
	return &Scanner{store: store, mediaRoot: mediaRoot, hub: hub, enricher: enricher}
}

func (s *Scanner) RunPeriodic(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		return
	}
	_, _ = s.ScanAll(ctx)
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_, _ = s.ScanAll(ctx)
		}
	}
}

func (s *Scanner) ScanAll(ctx context.Context) (int, error) {
	s.hub.Broadcast("scan:started", map[string]any{"library": "All Libraries"}, true)
	indexed := 0

	rows, err := s.store.Read.Query("SELECT id, name, media_type, root_path FROM libraries")
	if err != nil {
		return 0, err
	}
	type libRow struct{ id, name, mtype, root string }
	var libs []libRow
	for rows.Next() {
		var l libRow
		if err := rows.Scan(&l.id, &l.name, &l.mtype, &l.root); err == nil {
			libs = append(libs, l)
		}
	}
	_ = rows.Close()

	for i, lib := range libs {
		count, _ := s.ScanLibrary(ctx, lib.id, lib.mtype, lib.root)
		indexed += count
		pct := int(float64(i+1) / float64(max(1, len(libs))) * 100)
		s.hub.Broadcast("scan:progress", map[string]any{"library": lib.name, "percent": pct}, true)
	}

	s.store.Audit("", "scanner", "library.scan.completed", "All Libraries", "Indexed "+strconv.Itoa(indexed)+" media files.", "info")
	s.hub.Broadcast("scan:completed", map[string]any{"indexed": indexed, "percent": 100}, true)
	return indexed, nil
}

func (s *Scanner) ScanLibrary(ctx context.Context, libraryID, mediaType, rootPath string) (int, error) {
	count := 0
	absRoot, err := filepath.Abs(filepath.Clean(rootPath))
	if err != nil {
		return 0, err
	}
	err = filepath.WalkDir(absRoot, func(p string, d os.DirEntry, walkErr error) error {
		if walkErr != nil || d == nil || d.IsDir() {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}
		name := d.Name()
		// Exclude atomic staging files (.part / .owtmp / hidden files)
		lower := strings.ToLower(name)
		if strings.HasSuffix(lower, ".part") || strings.HasSuffix(lower, ".owtmp") || strings.HasPrefix(name, ".") {
			return nil
		}
		if !videoExts[strings.ToLower(filepath.Ext(name))] {
			return nil
		}

		info, err := d.Info()
		if err != nil {
			return nil
		}
		folder := filepath.Dir(p)
		if mediaType != "movie" && strings.HasPrefix(strings.ToLower(filepath.Base(folder)), "season ") {
			folder = filepath.Dir(folder)
		}

		title, year := ParseTitleYear(filepath.Base(folder))
		overview, rating, source := s.enricher.EnrichFolder(ctx, folder, mediaType, title, year)
		itemID := stableID("itm", folder)

		_, err = s.store.Write.Exec(`
			INSERT INTO media_items (id, library_id, type, title, year, folder_path, file_path, overview, rating, file_size, metadata_source, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
			ON CONFLICT(folder_path) DO UPDATE SET
				title = excluded.title,
				year = excluded.year,
				overview = CASE WHEN excluded.overview != '' THEN excluded.overview ELSE media_items.overview END,
				rating = CASE WHEN excluded.rating > 0 THEN excluded.rating ELSE media_items.rating END,
				metadata_source = excluded.metadata_source,
				updated_at = datetime('now')`,
			itemID, libraryID, mediaType, title, year, filepath.ToSlash(folder), filepath.ToSlash(p), overview, rating, info.Size(), source,
		)
		if err != nil {
			return nil
		}

		if mediaType != "movie" {
			if m := epRegex.FindStringSubmatch(name); len(m) == 3 {
				sn, _ := strconv.Atoi(m[1])
				en, _ := strconv.Atoi(m[2])
				subs := findSiblingSubtitles(p)
				subJSON, _ := json.Marshal(subs)
				_, _ = s.store.Write.Exec(`
					INSERT INTO episodes (id, media_item_id, season_number, episode_number, title, file_path, file_size, subtitle_paths)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(file_path) DO UPDATE SET file_size = excluded.file_size, subtitle_paths = excluded.subtitle_paths`,
					stableID("ep", p), itemID, sn, en, "Episode "+strconv.Itoa(en), filepath.ToSlash(p), info.Size(), string(subJSON),
				)
			}
		}
		count++
		return nil
	})
	_, _ = s.store.Write.Exec("UPDATE libraries SET item_count = ?, last_scanned_at = datetime('now') WHERE id = ?", count, libraryID)
	return count, err
}

func ParseTitleYear(folderName string) (string, int) {
	cleaned := strings.TrimSpace(folderName)
	if m := yearRegex.FindStringSubmatch(cleaned); len(m) == 2 {
		yr, _ := strconv.Atoi(m[1])
		title := strings.TrimSpace(yearRegex.ReplaceAllString(cleaned, ""))
		return title, yr
	}
	return cleaned, 0
}

func findSiblingSubtitles(videoPath string) []string {
	base := strings.TrimSuffix(videoPath, filepath.Ext(videoPath))
	matches, _ := filepath.Glob(base + "*.srt")
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		out = append(out, filepath.ToSlash(m))
	}
	return out
}

func stableID(prefix, key string) string {
	sum := sha1.Sum([]byte(strings.ToLower(filepath.ToSlash(key))))
	return prefix + "-" + hex.EncodeToString(sum[:8])
}
