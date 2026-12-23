package api

import (
	"encoding/json"
	"io/fs"
	"net/http"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/go-chi/chi/v5/middleware"
	"github.com/gorilla/websocket"
	"github.com/ownwatch/ownwatch/internal/auth"
	"github.com/ownwatch/ownwatch/internal/db"
	"github.com/ownwatch/ownwatch/internal/downloader"
	"github.com/ownwatch/ownwatch/internal/ingest"
	"github.com/ownwatch/ownwatch/internal/metadata"
	"github.com/ownwatch/ownwatch/internal/stream"
)

type Deps struct {
	Store       *db.Store
	MediaRoot   string
	StagingRoot string
	DataDir     string
	Scanner     *ingest.Scanner
	Metadata    *metadata.Chain
	Downloader  *downloader.Manager
	Hub         *Hub
	SPA         fs.FS
}

type Hub struct {
	mu      sync.RWMutex
	clients map[*websocket.Conn]bool
}

func NewHub() *Hub {
	return &Hub{clients: make(map[*websocket.Conn]bool)}
}

func (h *Hub) Broadcast(eventType string, payload map[string]any, _ bool) {
	msg, err := json.Marshal(map[string]any{
		"type":    eventType,
		"payload": payload,
		"ts":      time.Now().UTC().Format(time.RFC3339),
	})
	if err != nil {
		return
	}
	h.mu.RLock()
	defer h.mu.RUnlock()
	for conn := range h.clients {
		_ = conn.WriteMessage(websocket.TextMessage, msg)
	}
}

var wsUpgrader = websocket.Upgrader{
	CheckOrigin: func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		if origin == "" {
			return true
		}
		u, err := url.Parse(origin)
		if err != nil {
			return false
		}
		return strings.EqualFold(u.Host, r.Host)
	},
}

func NewRouter(d Deps) http.Handler {
	r := chi.NewRouter()
	r.Use(middleware.Recoverer)
	r.Use(middleware.RealIP)
	r.Use(func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
			next.ServeHTTP(w, req)
		})
	})

	limiter := auth.NewRateLimiter()

	r.Get("/api/health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "version": "0.3.0"})
	})

	r.Post("/api/auth/login", func(w http.ResponseWriter, req *http.Request) {
		if !limiter.Allow(req.RemoteAddr) {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many attempts"})
			return
		}
		var body struct {
			Username string `json:"username"`
			Password string `json:"password"`
		}
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
			return
		}
		var id, uname, dname, hash, role string
		var maxStreams int
		err := d.Store.Read.QueryRow(`
			SELECT id, username, display_name, password_hash, role, max_concurrent_streams
			FROM users WHERE username = ?`, body.Username).Scan(&id, &uname, &dname, &hash, &role, &maxStreams)
		if err != nil || !auth.VerifyPassword(body.Password, hash) {
			writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid credentials"})
			return
		}
		limiter.Reset(req.RemoteAddr)
		raw, csrf, _, err := auth.IssueSession(d.Store, id, req)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "session error"})
			return
		}
		auth.SetSessionCookie(w, raw, req.TLS != nil)
		writeJSON(w, http.StatusOK, map[string]any{
			"token":     raw,
			"csrfToken": csrf,
			"user":      map[string]any{"id": id, "username": uname, "displayName": dname, "role": role, "maxConcurrentStreams": maxStreams},
		})
	})

	r.Get("/api/stream/{itemID}", func(w http.ResponseWriter, req *http.Request) {
		p := authenticateRequest(d.Store, req)
		if p == nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		itemID := chi.URLParam(req, "itemID")
		var filePath string
		if err := d.Store.Read.QueryRow("SELECT file_path FROM media_items WHERE id = ?", itemID).Scan(&filePath); err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		stream.ServeDirectPlay(w, req, d.MediaRoot, filepath.FromSlash(filePath))
	})

	r.Get("/api/subtitles/{itemID}.vtt", func(w http.ResponseWriter, req *http.Request) {
		p := authenticateRequest(d.Store, req)
		if p == nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		itemID := chi.URLParam(req, "itemID")
		var filePath string
		if err := d.Store.Read.QueryRow("SELECT file_path FROM media_items WHERE id = ?", itemID).Scan(&filePath); err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		srtPath := strings.TrimSuffix(filepath.FromSlash(filePath), filepath.Ext(filePath)) + ".en.srt"
		if err := stream.ServeSRTAsVTT(w, d.MediaRoot, srtPath); err != nil {
			w.Header().Set("Content-Type", "text/vtt; charset=utf-8")
			_, _ = w.Write([]byte("WEBVTT\n\n"))
		}
	})

	r.Get("/ws", func(w http.ResponseWriter, req *http.Request) {
		if authenticateRequest(d.Store, req) == nil {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		conn, err := wsUpgrader.Upgrade(w, req, nil)
		if err != nil {
			return
		}
		d.Hub.mu.Lock()
		d.Hub.clients[conn] = true
		d.Hub.mu.Unlock()
		defer func() {
			d.Hub.mu.Lock()
			delete(d.Hub.clients, conn)
			d.Hub.mu.Unlock()
			_ = conn.Close()
		}()
		for {
			if _, _, err := conn.ReadMessage(); err != nil {
				break
			}
		}
	})

	r.Post("/api/admin/scan", func(w http.ResponseWriter, req *http.Request) {
		p := authenticateRequest(d.Store, req)
		if p == nil || p.Role != auth.RoleAdmin || !auth.VerifyCSRF(req, p) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "admin required"})
			return
		}
		go func() {
			_, _ = d.Scanner.ScanAll(req.Context())
		}()
		writeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
	})

	if d.SPA != nil {
		fileServer := http.FileServer(http.FS(d.SPA))
		r.NotFound(func(w http.ResponseWriter, req *http.Request) {
			clean := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(req.URL.Path)), "/")
			if _, err := fs.Stat(d.SPA, clean); err == nil {
				fileServer.ServeHTTP(w, req)
				return
			}
			indexBytes, err := fs.ReadFile(d.SPA, "index.html")
			if err != nil {
				http.NotFound(w, req)
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write(indexBytes)
		})
	}

	return r
}

func authenticateRequest(store *db.Store, req *http.Request) *auth.Principal {
	authz := req.Header.Get("Authorization")
	if strings.HasPrefix(strings.ToLower(authz), "bearer ") {
		if p, err := auth.LookupSession(store, strings.TrimSpace(authz[7:])); err == nil {
			return p
		}
	}
	if c, err := req.Cookie(auth.SessionCookieName); err == nil {
		if p, err := auth.LookupSession(store, c.Value); err == nil {
			return p
		}
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
