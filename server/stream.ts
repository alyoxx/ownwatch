import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';

const MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.srt': 'text/plain; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
};

const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;

/**
 * Resolves a file path and enforces strict containment within baseDir
 * using trailing separator checks, preventing traversal on POSIX and Windows.
 */
export function resolveConfinedPath(baseDir: string, candidatePath: string): string | null {
  if (!candidatePath || candidatePath.includes('\0')) return null;
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(candidatePath);

  // Reject Windows reserved device filenames in any segment
  const relative = path.relative(normalizedBase, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  for (const segment of relative.split(path.sep)) {
    if (WINDOWS_RESERVED.test(segment)) return null;
  }

  const sep = path.sep;
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + sep)) {
    return null;
  }
  return resolved;
}

/**
 * Converts SubRip (.srt) subtitle text to WebVTT (.vtt) entirely in memory
 * without writing any temporary files to disk.
 */
export function convertSrtToVtt(srt: string): string {
  const normalized = srt
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!normalized) return 'WEBVTT\n\n';
  if (normalized.startsWith('WEBVTT')) return `${normalized}\n`;

  const lines = normalized.split('\n').map((line) => {
    // Convert SRT timestamp comma separators (00:00:01,500 --> 00:00:04,000) to WebVTT dots
    if (/^\d{2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{2}:\d{2}:\d{2},\d{3}/.test(line.trim())) {
      return line.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
    }
    return line;
  });

  return `WEBVTT\n\n${lines.join('\n')}\n`;
}

export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

export function streamFileWithRange(req: Request, res: Response, filePath: string): void {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const lastModified = stat.mtime.toUTCString();
  const etag = `"${crypto.createHash('sha1').update(`${fileSize}-${stat.mtimeMs}`).digest('hex').slice(0, 20)}"`;
  const mimeType = getMimeType(filePath);

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimeType);
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }

  const rangeHeader = req.headers.range;
  if (!rangeHeader) {
    res.status(200);
    res.setHeader('Content-Length', String(fileSize));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
    return;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) {
    res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
    return;
  }

  const [, startStr, endStr] = match;
  let start = startStr ? Number.parseInt(startStr, 10) : 0;
  let end = endStr ? Number.parseInt(endStr, 10) : fileSize - 1;

  if (!startStr && endStr) {
    // Suffix byte range bytes=-N
    const suffixLength = Number.parseInt(endStr, 10);
    start = Math.max(0, fileSize - suffixLength);
    end = fileSize - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end >= fileSize || start > end) {
    res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
    return;
  }

  const chunkSize = end - start + 1;
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
  res.setHeader('Content-Length', String(chunkSize));

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  fs.createReadStream(filePath, { start, end }).pipe(res);
}

/**
 * Validates that an external outbound URL uses http/https and blocks cloud metadata
 * endpoints. For general metadata/downloads, also blocks loopback and private subnets.
 */
export function validateExternalUrl(rawUrl: string, allowPrivateLan = false): { ok: boolean; url?: URL; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Invalid URL format' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only http:// and https:// URLs are permitted' };
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal') {
    return { ok: false, error: 'Blocked metadata endpoint address' };
  }
  if (!allowPrivateLan) {
    if (
      host === 'localhost' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.startsWith('169.254.')
    ) {
      return { ok: false, error: 'Blocked private or loopback address' };
    }
  }
  return { ok: true, url: parsed };
}

/**
 * Cross-device safe atomic move (mirrors Go's EXDEV / Windows lock fallback).
 */
export async function moveFileAtomic(sourcePath: string, targetPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  try {
    fs.renameSync(sourcePath, targetPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EXDEV' || code === 'EPERM' || code === 'EBUSY') {
      await fs.promises.copyFile(sourcePath, targetPath);
      await fs.promises.unlink(sourcePath);
      return;
    }
    throw err;
  }
}

export function sanitizeFolderSegment(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '');
  if (!cleaned || WINDOWS_RESERVED.test(cleaned)) {
    return 'Untitled';
  }
  return cleaned;
}

export function formatLibraryTargetPath(params: {
  rootDir: string;
  mediaType: 'movie' | 'series' | 'anime';
  title: string;
  year: number;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
  ext: string;
}): string {
  const safeTitle = sanitizeFolderSegment(params.title);
  const safeExt = params.ext.startsWith('.') ? params.ext.toLowerCase() : `.${params.ext.toLowerCase()}`;
  if (params.mediaType === 'movie') {
    const folder = params.year > 0 ? `${safeTitle} (${params.year})` : safeTitle;
    return path.join(params.rootDir, folder, `${folder}${safeExt}`);
  }
  const season = String(params.seasonNumber || 1).padStart(2, '0');
  const episode = String(params.episodeNumber || 1).padStart(2, '0');
  return path.join(params.rootDir, safeTitle, `Season ${season}`, `${safeTitle} - S${season}E${episode}${safeExt}`);
}
