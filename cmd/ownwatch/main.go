package main

import (
	"context"
	"embed"
	"flag"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/ownwatch/ownwatch/internal/api"
	"github.com/ownwatch/ownwatch/internal/db"
	"github.com/ownwatch/ownwatch/internal/downloader"
	"github.com/ownwatch/ownwatch/internal/ingest"
	"github.com/ownwatch/ownwatch/internal/metadata"
)

//go:embed all:dist
var embeddedSPA embed.FS

func defaultDataDir() string {
	if runtime.GOOS == "windows" {
		if pd := os.Getenv("ProgramData"); pd != "" {
			return filepath.Join(pd, "OwnWatch")
		}
		if la := os.Getenv("LOCALAPPDATA"); la != "" {
			return filepath.Join(la, "OwnWatch")
		}
	}
	if xdg := os.Getenv("XDG_DATA_HOME"); xdg != "" {
		return filepath.Join(xdg, "ownwatch")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "./data"
	}
	return filepath.Join(home, ".local", "share", "ownwatch")
}

func main() {
	var (
		dataDir      = flag.String("data-dir", defaultDataDir(), "Directory for SQLite database, staging, and cached assets")
		bindAddr     = flag.String("bind", "0.0.0.0", "Bind interface address")
		port         = flag.Int("port", 8080, "HTTP listen port")
		scanInterval = flag.Duration("scan-interval", 5*time.Minute, "Periodic filesystem scan interval")
		serviceMode  = flag.String("service", "", "Optional service mode metadata (systemd, windows-service)")
	)
	flag.Parse()

	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	absDataDir, err := filepath.Abs(filepath.Clean(*dataDir))
	if err != nil {
		logger.Error("invalid data-dir", "err", err)
		os.Exit(1)
	}
	if err := os.MkdirAll(absDataDir, 0o750); err != nil {
		logger.Error("failed to create data-dir", "path", absDataDir, "err", err)
		os.Exit(1)
	}

	mediaRoot := filepath.Join(absDataDir, "media")
	stagingRoot := filepath.Join(absDataDir, "staging")
	for _, sub := range []string{"Movies", "Series", "Anime"} {
		_ = os.MkdirAll(filepath.Join(mediaRoot, sub), 0o755)
	}
	_ = os.MkdirAll(stagingRoot, 0o755)

	store, err := db.Open(filepath.Join(absDataDir, "ownwatch.db"))
	if err != nil {
		logger.Error("sqlite initialization failed", "err", err)
		os.Exit(1)
	}
	defer store.Close()

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	hub := api.NewHub()
	metaChain := metadata.NewChain(store)
	scanner := ingest.NewScanner(store, mediaRoot, hub, metaChain)
	dlManager := downloader.NewManager(store, stagingRoot, mediaRoot, scanner, hub)

	go scanner.RunPeriodic(ctx, *scanInterval)
	go dlManager.Run(ctx)

	spaFS, err := fs.Sub(embeddedSPA, "dist")
	if err != nil {
		logger.Warn("embedded SPA not present; API-only mode", "err", err)
		spaFS = nil
	}

	router := api.NewRouter(api.Deps{
		Store:       store,
		MediaRoot:   mediaRoot,
		StagingRoot: stagingRoot,
		DataDir:     absDataDir,
		Scanner:     scanner,
		Metadata:    metaChain,
		Downloader:  dlManager,
		Hub:         hub,
		SPA:         spaFS,
	})

	addr := fmt.Sprintf("%s:%d", *bindAddr, *port)
	srv := &http.Server{
		Addr:              addr,
		Handler:           router,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	go func() {
		logger.Info("OwnWatch started", "addr", addr, "dataDir", filepath.ToSlash(absDataDir), "service", *serviceMode)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("server error", "err", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	logger.Info("shutting down gracefully")
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()
	_ = srv.Shutdown(shutdownCtx)
}
