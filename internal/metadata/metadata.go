package metadata

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/ownwatch/ownwatch/internal/db"
)

var htmlTagRe = regexp.MustCompile(`<[^>]+>`)

// MetadataProvider defines the pluggable enrichment chain interface.
type MetadataProvider interface {
	Name() string
	Lookup(ctx context.Context, mediaType, title string, year int) (overview string, rating float64, ok bool)
}

type Chain struct {
	store  *db.Store
	client *http.Client
}

func NewChain(store *db.Store) *Chain {
	return &Chain{
		store: store,
		client: &http.Client{
			Timeout: 5 * time.Second,
		},
	}
}

type localSidecar struct {
	Title    string  `json:"title"`
	Overview string  `json:"overview"`
	Rating   float64 `json:"rating"`
}

type localNFO struct {
	Plot   string  `xml:"plot"`
	Rating float64 `xml:"rating"`
}

// EnrichFolder applies priority order:
// 1. Local metadata.json / .nfo (always wins)
// 2. Cached SQLite entry
// 3. TVmaze zero-config API (series/anime)
func (c *Chain) EnrichFolder(ctx context.Context, folderPath, mediaType, title string, year int) (string, float64, string) {
	// 1. Local metadata.json
	jsonPath := filepath.Join(folderPath, "metadata.json")
	if b, err := os.ReadFile(jsonPath); err == nil {
		var side localSidecar
		if json.Unmarshal(b, &side) == nil && (side.Overview != "" || side.Rating > 0) {
			return side.Overview, side.Rating, "local"
		}
	}
	// Local .nfo
	if matches, _ := filepath.Glob(filepath.Join(folderPath, "*.nfo")); len(matches) > 0 {
		if b, err := os.ReadFile(matches[0]); err == nil {
			var nfo localNFO
			if xml.Unmarshal(b, &nfo) == nil && (nfo.Plot != "" || nfo.Rating > 0) {
				return strings.TrimSpace(nfo.Plot), nfo.Rating, "local"
			}
		}
	}

	// 2. SQLite cache lookup
	cacheKey := fmt.Sprintf("tvmaze:%s:%d", strings.ToLower(title), year)
	var payload, expires string
	if err := c.store.Read.QueryRow("SELECT payload_json, expires_at FROM metadata_cache WHERE cache_key = ?", cacheKey).Scan(&payload, &expires); err == nil {
		if t, err := time.Parse(time.RFC3339, expires); err == nil && time.Now().UTC().Before(t) {
			var cached localSidecar
			if json.Unmarshal([]byte(payload), &cached) == nil {
				return cached.Overview, cached.Rating, "tvmaze"
			}
		}
	}

	// 3. Live TVmaze lookup (zero-config, no key required)
	if mediaType != "movie" {
		if ov, rat, ok := c.fetchTVmaze(ctx, title); ok {
			b, _ := json.Marshal(localSidecar{Title: title, Overview: ov, Rating: rat})
			exp := time.Now().UTC().Add(24 * time.Hour).Format(time.RFC3339)
			_, _ = c.store.Write.Exec(`
				INSERT INTO metadata_cache (cache_key, provider, payload_json, expires_at)
				VALUES (?, 'tvmaze', ?, ?)
				ON CONFLICT(cache_key) DO UPDATE SET payload_json = excluded.payload_json, expires_at = excluded.expires_at`,
				cacheKey, string(b), exp,
			)
			return ov, rat, "tvmaze"
		}
	}

	return "", 0, "local"
}

func (c *Chain) fetchTVmaze(ctx context.Context, title string) (string, float64, bool) {
	endpoint := "https://api.tvmaze.com/singlesearch/shows?q=" + url.QueryEscape(title)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", 0, false
	}
	req.Header.Set("User-Agent", "OwnWatch/0.3 (+https://github.com/ownwatch/ownwatch)")

	resp, err := c.client.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return "", 0, false
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return "", 0, false
	}
	var res struct {
		Summary string `json:"summary"`
		Rating  struct {
			Average float64 `json:"average"`
		} `json:"rating"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		return "", 0, false
	}
	overview := strings.TrimSpace(htmlTagRe.ReplaceAllString(res.Summary, ""))
	return overview, res.Rating.Average, true
}
