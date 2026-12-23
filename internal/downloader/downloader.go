package downloader

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ownwatch/ownwatch/internal/db"
	"github.com/ownwatch/ownwatch/internal/ingest"
	"github.com/ownwatch/ownwatch/internal/stream"
)

var (
	invalidCharsRe = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1f]`)
	reservedRe     = regexp.MustCompile(`(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$`)
)

type Job struct {
	ID              string `json:"id"`
	Provider        string `json:"provider"`
	MediaType       string `json:"mediaType"`
	Title           string `json:"title"`
	Year            int    `json:"year"`
	SeasonNumber    int    `json:"seasonNumber"`
	EpisodeNumber   int    `json:"episodeNumber"`
	Quality         string `json:"quality"`
	DownloadURL     string `json:"downloadUrl"`
	TargetPath      string `json:"targetPath"`
	TempPath        string `json:"tempPath"`
	Status          string `json:"status"`
	BytesDownloaded int64  `json:"bytesDownloaded"`
	TotalBytes      int64  `json:"totalBytes"`
	RetryCount      int    `json:"retryCount"`
}

type Manager struct {
	store       *db.Store
	stagingRoot string
	mediaRoot   string
	scanner     *ingest.Scanner
	hub         ingest.EventBroadcaster
	client      *http.Client
}

func NewManager(store *db.Store, stagingRoot, mediaRoot string, scanner *ingest.Scanner, hub ingest.EventBroadcaster) *Manager {
	return &Manager{
		store:       store,
		stagingRoot: stagingRoot,
		mediaRoot:   mediaRoot,
		scanner:     scanner,
		hub:         hub,
		client:      &http.Client{Timeout: 0},
	}
}

func (m *Manager) Run(ctx context.Context) {
	ticker := time.NewTicker(4 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.processNext(ctx)
		}
	}
}

func (m *Manager) processNext(ctx context.Context) {
	var j Job
	err := m.store.Read.QueryRow(`
		SELECT id, provider, media_type, title, year, COALESCE(season_number,0), COALESCE(episode_number,0),
		       quality, download_url, target_path, temp_path, bytes_downloaded, total_bytes, retry_count
		FROM download_jobs
		WHERE status = 'queued' AND download_url != ''
		ORDER BY created_at ASC LIMIT 1`).Scan(
		&j.ID, &j.Provider, &j.MediaType, &j.Title, &j.Year, &j.SeasonNumber, &j.EpisodeNumber,
		&j.Quality, &j.DownloadURL, &j.TargetPath, &j.TempPath, &j.BytesDownloaded, &j.TotalBytes, &j.RetryCount,
	)
	if err != nil {
		return
	}

	if err := m.executeJob(ctx, j); err != nil {
		_, _ = m.store.Write.Exec(`
			UPDATE download_jobs SET status = 'failed', error_message = ?, retry_count = retry_count + 1, updated_at = datetime('now')
			WHERE id = ?`, err.Error(), j.ID)
		m.hub.Broadcast("download:updated", map[string]any{"id": j.ID, "status": "failed", "error": err.Error()}, true)
	}
}

// executeJob supports resumable HTTP Range downloads into a .part staging file,
// then moves atomically into the strict OwnWatch library layout and triggers ingest.
func (m *Manager) executeJob(ctx context.Context, j Job) error {
	if j.TempPath == "" {
		j.TempPath = filepath.Join(m.stagingRoot, j.ID+".part")
	}
	if j.TargetPath == "" {
		j.TargetPath = FormatTargetPath(m.mediaRoot, j.MediaType, j.Title, j.Year, j.SeasonNumber, j.EpisodeNumber, ".mp4")
	}
	if _, err := stream.ResolveConfinedPath(m.mediaRoot, j.TargetPath); err != nil {
		return err
	}

	_, _ = m.store.Write.Exec("UPDATE download_jobs SET status = 'downloading', temp_path = ?, target_path = ?, updated_at = datetime('now') WHERE id = ?", j.TempPath, j.TargetPath, j.ID)

	var offset int64
	if st, err := os.Stat(j.TempPath); err == nil {
		offset = st.Size()
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, j.DownloadURL, nil)
	if err != nil {
		return err
	}
	if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}

	resp, err := m.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("upstream returned HTTP %d", resp.StatusCode)
	}

	flags := os.O_CREATE | os.O_WRONLY
	if resp.StatusCode == http.StatusPartialContent {
		flags |= os.O_APPEND
	} else {
		offset = 0
		flags |= os.O_TRUNC
	}

	out, err := os.OpenFile(j.TempPath, flags, 0o644)
	if err != nil {
		return err
	}
	written, copyErr := io.Copy(out, resp.Body)
	syncErr := out.Sync()
	_ = out.Close()
	if copyErr != nil {
		return copyErr
	}
	if syncErr != nil {
		return syncErr
	}

	total := offset + written
	_, _ = m.store.Write.Exec("UPDATE download_jobs SET status = 'moving', bytes_downloaded = ?, total_bytes = ?, updated_at = datetime('now') WHERE id = ?", total, total, j.ID)

	if err := stream.MoveAtomic(j.TempPath, j.TargetPath); err != nil {
		return err
	}

	// Write local metadata.json sidecar beside finalized media file
	sidecar := map[string]any{"title": j.Title, "year": j.Year, "type": j.MediaType, "quality": j.Quality, "provider": j.Provider}
	if b, err := json.MarshalIndent(sidecar, "", "  "); err == nil {
		_ = os.WriteFile(filepath.Join(filepath.Dir(j.TargetPath), "metadata.json"), b, 0o644)
	}

	_, _ = m.store.Write.Exec("UPDATE download_jobs SET status = 'completed', speed_bps = 0, updated_at = datetime('now') WHERE id = ?", j.ID)
	m.store.Audit("", "downloader", "download.completed", j.Title, filepath.ToSlash(j.TargetPath), "info")
	m.hub.Broadcast("download:completed", map[string]any{"id": j.ID, "title": j.Title, "targetPath": filepath.ToSlash(j.TargetPath)}, true)

	_, _ = m.scanner.ScanAll(ctx)
	return nil
}

func SanitizeSegment(name string) string {
	s := strings.TrimSpace(invalidCharsRe.ReplaceAllString(name, " "))
	s = strings.TrimRight(s, ".")
	if s == "" || reservedRe.MatchString(s) {
		return "Untitled"
	}
	return s
}

func FormatTargetPath(mediaRoot, mediaType, title string, year, season, episode int, ext string) string {
	safeTitle := SanitizeSegment(title)
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	if mediaType == "movie" {
		folder := safeTitle
		if year > 0 {
			folder = fmt.Sprintf("%s (%d)", safeTitle, year)
		}
		return filepath.Join(mediaRoot, "Movies", folder, folder+ext)
	}
	if season <= 0 {
		season = 1
	}
	if episode <= 0 {
		episode = 1
	}
	seasonDir := fmt.Sprintf("Season %02d", season)
	fileName := fmt.Sprintf("%s - S%02dE%02d%s", safeTitle, season, episode, ext)
	return filepath.Join(mediaRoot, "Series", safeTitle, seasonDir, fileName)
}
