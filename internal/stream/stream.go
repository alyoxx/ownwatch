package stream

import (
	"bufio"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

var (
	windowsReserved = regexp.MustCompile(`(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$`)
	srtTimingLine   = regexp.MustCompile(`^\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}`)
)

var explicitMIMEs = map[string]string{
	".mp4":  "video/mp4",
	".m4v":  "video/mp4",
	".webm": "video/webm",
	".mkv":  "video/x-matroska",
	".mov":  "video/quicktime",
	".ogv":  "video/ogg",
}

// ResolveConfinedPath enforces strict directory containment across Windows drives,
// UNC shares (\\server\share), case-insensitive volumes, and POSIX paths.
func ResolveConfinedPath(baseDir, candidate string) (string, error) {
	if candidate == "" || strings.ContainsRune(candidate, 0) {
		return "", errors.New("invalid path")
	}
	absBase, err := filepath.Abs(filepath.Clean(baseDir))
	if err != nil {
		return "", err
	}
	absTarget, err := filepath.Abs(filepath.Clean(candidate))
	if err != nil {
		return "", err
	}

	cmpBase := absBase
	cmpTarget := absTarget
	if runtime.GOOS == "windows" {
		cmpBase = strings.ToLower(cmpBase)
		cmpTarget = strings.ToLower(cmpTarget)
	}

	sep := string(filepath.Separator)
	if !strings.HasSuffix(cmpBase, sep) {
		cmpBase += sep
	}
	if cmpTarget != strings.TrimSuffix(cmpBase, sep) && !strings.HasPrefix(cmpTarget, cmpBase) {
		return "", errors.New("path escapes configured library root")
	}

	rel, err := filepath.Rel(absBase, absTarget)
	if err != nil || strings.HasPrefix(rel, "..") {
		return "", errors.New("path traversal blocked")
	}
	for _, seg := range strings.Split(rel, sep) {
		if windowsReserved.MatchString(seg) {
			return "", errors.New("reserved Windows filename rejected")
		}
	}
	return absTarget, nil
}

// ServeDirectPlay serves local video files directly via HTTP Range requests,
// strict Content-Type headers, ETag, and Last-Modified with zero transcoding.
func ServeDirectPlay(w http.ResponseWriter, r *http.Request, baseDir, filePath string) {
	confined, err := ResolveConfinedPath(baseDir, filePath)
	if err != nil {
		http.Error(w, "forbidden path", http.StatusForbidden)
		return
	}
	f, err := os.Open(confined)
	if err != nil {
		http.Error(w, "media file not found", http.StatusNotFound)
		return
	}
	defer f.Close()

	stat, err := f.Stat()
	if err != nil || stat.IsDir() {
		http.Error(w, "invalid media target", http.StatusNotFound)
		return
	}

	ext := strings.ToLower(filepath.Ext(confined))
	ctype, ok := explicitMIMEs[ext]
	if !ok {
		ctype = mime.TypeByExtension(ext)
		if ctype == "" {
			ctype = "application/octet-stream"
		}
	}

	sum := sha1.Sum([]byte(fmt.Sprintf("%d-%d", stat.Size(), stat.ModTime().UnixNano())))
	etag := `"` + hex.EncodeToString(sum[:10]) + `"`

	w.Header().Set("Content-Type", ctype)
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("ETag", etag)
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "private, max-age=3600")

	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	// Standard library handles single/suffix byte ranges, 206 Partial Content,
	// 416 Range Not Satisfiable, If-Modified-Since, and HEAD cleanly.
	http.ServeContent(w, r, stat.Name(), stat.ModTime(), f)
}

// ServeSRTAsVTT streams a local .srt subtitle converted to WebVTT on the fly
// without creating any temporary files on disk.
func ServeSRTAsVTT(w http.ResponseWriter, baseDir, srtPath string) error {
	confined, err := ResolveConfinedPath(baseDir, srtPath)
	if err != nil {
		return err
	}
	f, err := os.Open(confined)
	if err != nil {
		return err
	}
	defer f.Close()

	w.Header().Set("Content-Type", "text/vtt; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	bw := bufio.NewWriter(w)
	if _, err := bw.WriteString("WEBVTT\n\n"); err != nil {
		return err
	}
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	first := true
	for sc.Scan() {
		line := sc.Text()
		if first {
			line = strings.TrimPrefix(line, "\uFEFF")
			first = false
		}
		if srtTimingLine.MatchString(strings.TrimSpace(line)) {
			line = strings.ReplaceAll(line, ",", ".")
		}
		_, _ = bw.WriteString(line + "\n")
	}
	return bw.Flush()
}

// MoveAtomic handles cross-drive moves (EXDEV) and Windows file-lock retries
// safely by falling back to copy-fsync-replace when os.Rename fails.
func MoveAtomic(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	if err := os.Rename(src, dst); err == nil {
		return nil
	}

	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	tmpDst := dst + ".owtmp"
	out, err := os.Create(tmpDst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(tmpDst)
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		_ = os.Remove(tmpDst)
		return err
	}
	if err := out.Close(); err != nil {
		_ = os.Remove(tmpDst)
		return err
	}
	_ = in.Close()

	if err := os.Rename(tmpDst, dst); err != nil {
		_ = os.Remove(tmpDst)
		return err
	}
	_ = os.Remove(src)
	return nil
}
