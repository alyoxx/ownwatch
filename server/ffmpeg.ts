import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';

export interface FFmpegCapabilities {
  available: boolean;
  ffmpegPath: string;
  ffprobePath: string;
  version: string;
  hwAccels: string[];
}

export interface MediaProbeInfo {
  durationSec: number;
  videoCodec: string;
  audioCodec: string;
  width: number;
  height: number;
  bitrateBps: number;
}

let cachedCaps: FFmpegCapabilities | null = null;

function runBinary(bin: string, args: string[], timeoutMs = 4000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(bin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      resolve({ ok: false, stdout, stderr: 'Timed out' });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout, stderr: 'Binary not found' });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout, stderr });
    });
  });
}

/**
 * Probes whether FFmpeg and FFprobe are installed on the host machine.
 * Uses shell: false to prevent command injection on all platforms.
 */
export async function detectFFmpeg(forceRefresh = false): Promise<FFmpegCapabilities> {
  if (cachedCaps && !forceRefresh) return cachedCaps;

  const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
  const ffprobePath = process.env.FFPROBE_PATH || 'ffprobe';

  const ver = await runBinary(ffmpegPath, ['-version'], 3500);
  if (!ver.ok) {
    cachedCaps = {
      available: false,
      ffmpegPath,
      ffprobePath,
      version: '',
      hwAccels: [],
    };
    return cachedCaps;
  }

  const firstLine = ver.stdout.split('\n')[0] || '';
  const match = /ffmpeg version\s+([^\s]+)/i.exec(firstLine);
  const hw = await runBinary(ffmpegPath, ['-hwaccels'], 3500);
  const hwAccels = hw.ok
    ? hw.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.toLowerCase().startsWith('hardware acceleration'))
    : [];

  cachedCaps = {
    available: true,
    ffmpegPath,
    ffprobePath,
    version: match ? match[1] : 'installed',
    hwAccels,
  };
  return cachedCaps;
}

/**
 * Runs ffprobe against a validated local media file to extract exact codecs, resolution, and duration.
 */
export async function probeMediaFile(filePath: string): Promise<MediaProbeInfo | null> {
  const caps = await detectFFmpeg();
  if (!caps.available) return null;

  const res = await runBinary(
    caps.ffprobePath,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    8000
  );
  if (!res.ok) return null;

  try {
    const parsed = JSON.parse(res.stdout) as {
      format?: { duration?: string; bit_rate?: string };
      streams?: Array<{ codec_type?: string; codec_name?: string; width?: number; height?: number }>;
    };
    const video = parsed.streams?.find((s) => s.codec_type === 'video');
    const audio = parsed.streams?.find((s) => s.codec_type === 'audio');
    return {
      durationSec: Math.round(Number(parsed.format?.duration || 0)),
      videoCodec: (video?.codec_name || 'unknown').toUpperCase(),
      audioCodec: (audio?.codec_name || 'unknown').toUpperCase(),
      width: Number(video?.width || 0),
      height: Number(video?.height || 0),
      bitrateBps: Number(parsed.format?.bit_rate || 0),
    };
  } catch {
    return null;
  }
}

/**
 * Extracts a crisp JPEG poster frame from a local video file via FFmpeg when no artwork exists.
 */
export async function extractThumbnail(videoPath: string, outputJpgPath: string, atSec = 10): Promise<boolean> {
  const caps = await detectFFmpeg();
  if (!caps.available) return false;
  fs.mkdirSync(path.dirname(outputJpgPath), { recursive: true });
  const res = await runBinary(
    caps.ffmpegPath,
    [
      '-y',
      '-ss',
      String(Math.max(0, Math.floor(atSec))),
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      outputJpgPath,
    ],
    15000
  );
  return res.ok && fs.existsSync(outputJpgPath);
}

/**
 * Streams a browser-compatible fragmented MP4 transcode via FFmpeg for MKV / HEVC / AC3 files
 * that cannot be Direct Played natively. Cleans up the child process automatically when the client disconnects.
 */
export async function streamTranscodedMp4(
  req: Request,
  res: Response,
  filePath: string,
  options: { startSec?: number; height?: number } = {}
): Promise<boolean> {
  const caps = await detectFFmpeg();
  if (!caps.available) {
    res.status(503).json({
      error: 'FFmpeg is not installed on this server. Re-run the installer (install.sh / install.ps1) to enable transcoding.',
    });
    return false;
  }

  const startSec = Math.max(0, Math.floor(options.startSec || 0));
  const targetHeight = options.height && [480, 720, 1080].includes(options.height) ? options.height : 0;

  const args: string[] = ['-hide_banner', '-loglevel', 'error'];
  if (startSec > 0) {
    args.push('-ss', String(startSec));
  }
  args.push('-i', filePath);
  if (targetHeight > 0) {
    args.push('-vf', `scale=-2:${targetHeight}`);
  }
  args.push(
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '23',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '160k',
    '-ac', '2',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    'pipe:1'
  );

  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-OwnWatch-Stream-Mode', 'ffmpeg-transcode');

  const proc: ChildProcess = spawn(caps.ffmpegPath, args, {
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  proc.stdout?.pipe(res);

  const cleanup = () => {
    if (!proc.killed) {
      proc.kill('SIGTERM');
    }
  };
  req.on('close', cleanup);
  res.on('close', cleanup);

  proc.on('error', () => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'FFmpeg failed to start.' });
    }
    res.end();
  });

  return true;
}
