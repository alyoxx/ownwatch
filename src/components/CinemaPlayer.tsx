import { useEffect, useRef, useState, useCallback } from 'react';
import {
  Play,
  Pause,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  Subtitles,
  RotateCcw,
  RotateCw,
  SkipForward,
  ArrowLeft,
} from 'lucide-react';
import type { Episode, MediaDetail } from '../types';
import { apiFetch, formatTimecode } from '../lib/api';

interface Cue {
  start: number;
  end: number;
  text: string;
}

interface CinemaPlayerProps {
  media: MediaDetail;
  episode: Episode | null;
  onClose: () => void;
  onNextEpisode?: () => void;
  onProgressSaved?: () => void;
}

export function CinemaPlayer({ media, episode, onClose, onNextEpisode, onProgressSaved }: CinemaPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const playable = Boolean(episode ? episode.hasPlayableFile : media.hasPlayableFile);
  const targetDuration = episode?.durationSec || media.runtimeSec || 180;
  const initialPos = episode?.progress?.positionSec ?? media.progress?.positionSec ?? 0;

  const [isPlaying, setIsPlaying] = useState(true);
  const [currentTime, setCurrentTime] = useState(playable ? initialPos : 0);
  const [duration, setDuration] = useState(playable ? targetDuration : 32);
  const [volume, setVolume] = useState(0.85);
  const [muted, setMuted] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showSubtitles, setShowSubtitles] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [cues, setCues] = useState<Cue[]>([]);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [streamMode, setStreamMode] = useState<'direct' | 'transcode'>('direct');
  const [transcodeHeight, setTranscodeHeight] = useState<number>(1080);
  const hideTimerRef = useRef<number | null>(null);

  const directUrl = `/api/stream/${encodeURIComponent(media.id)}?st=${encodeURIComponent(media.streamToken)}${
    episode ? `&episodeId=${encodeURIComponent(episode.id)}` : ''
  }`;
  const transcodeUrl = `/api/transcode/${encodeURIComponent(media.id)}?st=${encodeURIComponent(media.streamToken)}${
    episode ? `&episodeId=${encodeURIComponent(episode.id)}` : ''
  }&height=${transcodeHeight}`;
  const streamUrl = streamMode === 'transcode' ? transcodeUrl : directUrl;
  const subtitleUrl = `/api/subtitles/${encodeURIComponent(media.id)}.vtt?st=${encodeURIComponent(media.streamToken)}${
    episode ? `&episodeId=${encodeURIComponent(episode.id)}` : ''
  }`;

  // Fetch parsed SRT->VTT cues from the live backend converter for preview mode
  useEffect(() => {
    let active = true;
    const epQuery = episode ? `?episodeId=${encodeURIComponent(episode.id)}` : '';
    apiFetch<{ cues: Cue[] }>(`/api/subtitles/${encodeURIComponent(media.id)}/preview-cues${epQuery}`)
      .then((res) => {
        if (active) setCues(res.cues || []);
      })
      .catch(() => {
        if (active) setCues([]);
      });
    return () => {
      active = false;
    };
  }, [media.id, episode?.id]);

  // Reset timeline on episode change
  useEffect(() => {
    setCurrentTime(playable ? episode?.progress?.positionSec || 0 : 0);
    setDuration(playable ? episode?.durationSec || media.runtimeSec || 180 : 32);
    setIsPlaying(true);
  }, [episode?.id, media.id, playable, media.runtimeSec]);

  // Sync progress to SQLite backend periodically
  const saveProgress = useCallback(
    (pos: number, dur: number) => {
      apiFetch('/api/progress', {
        method: 'POST',
        body: JSON.stringify({
          mediaItemId: media.id,
          episodeId: episode?.id || '',
          positionSec: playable ? pos : Math.min(targetDuration, Math.max(initialPos, Math.round((pos / Math.max(1, dur)) * targetDuration))),
          durationSec: targetDuration,
        }),
      })
        .then(() => onProgressSaved?.())
        .catch(() => {});
    },
    [media.id, episode?.id, playable, targetDuration, initialPos, onProgressSaved]
  );

  // Smooth timer loop when running in subtitle-synced cinema preview mode
  useEffect(() => {
    if (playable || !isPlaying) return;
    const interval = window.setInterval(() => {
      setCurrentTime((prev) => {
        const next = prev + 0.1 * playbackRate;
        if (next >= duration) {
          if (onNextEpisode) {
            onNextEpisode();
            return 0;
          }
          setIsPlaying(false);
          return duration;
        }
        return next;
      });
    }, 100);
    return () => window.clearInterval(interval);
  }, [playable, isPlaying, playbackRate, duration, onNextEpisode]);

  // Periodic watch progress persistence
  useEffect(() => {
    const sync = window.setInterval(() => {
      if (isPlaying && currentTime > 2) saveProgress(currentTime, duration);
    }, 8000);
    return () => window.clearInterval(sync);
  }, [isPlaying, currentTime, duration, saveProgress]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (playable && v) {
      if (v.paused) {
        v.play().catch(() => {});
        setIsPlaying(true);
      } else {
        v.pause();
        setIsPlaying(false);
      }
      return;
    }
    setIsPlaying((prev) => !prev);
  }, [playable]);

  const seekBy = useCallback(
    (delta: number) => {
      const v = videoRef.current;
      if (playable && v) {
        v.currentTime = Math.max(0, Math.min(v.duration || duration, v.currentTime + delta));
        setCurrentTime(v.currentTime);
        return;
      }
      setCurrentTime((prev) => Math.max(0, Math.min(duration, prev + delta)));
    },
    [playable, duration]
  );

  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      containerRef.current?.requestFullscreen?.().catch(() => {});
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Apple TV / desktop media keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === ' ' || e.key.toLowerCase() === 'k') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
        e.preventDefault();
        seekBy(-10);
      } else if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
        e.preventDefault();
        seekBy(10);
      } else if (e.key.toLowerCase() === 'm') {
        setMuted((prev) => !prev);
      } else if (e.key.toLowerCase() === 'c') {
        setShowSubtitles((prev) => !prev);
      } else if (e.key.toLowerCase() === 'f') {
        toggleFullscreen();
      } else if (e.key === 'Escape') {
        if (!document.fullscreenElement) {
          saveProgress(currentTime, duration);
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [togglePlay, seekBy, toggleFullscreen, onClose, saveProgress, currentTime, duration]);

  // Sync volume & playback rate to real video tag when mounted
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = muted ? 0 : volume;
    v.muted = muted;
    v.playbackRate = playbackRate;
    const track = v.textTracks?.[0];
    if (track) track.mode = showSubtitles ? 'showing' : 'hidden';
  }, [volume, muted, playbackRate, showSubtitles]);

  const revealControls = () => {
    setControlsVisible(true);
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    hideTimerRef.current = window.setTimeout(() => {
      if (isPlaying) setControlsVisible(false);
    }, 3200);
  };

  const activeCue = showSubtitles
    ? cues.find((c) => currentTime >= c.start && currentTime <= c.end)
    : undefined;

  const progressPct = duration > 0 ? (currentTime / duration) * 100 : 0;

  return (
    <div
      ref={containerRef}
      onMouseMove={revealControls}
      onClick={() => {
        revealControls();
        setSpeedMenuOpen(false);
      }}
      className="fixed inset-0 z-50 flex flex-col bg-black select-none"
      role="dialog"
      aria-label={`Playing ${media.title}`}
    >
      {/* Video / Cinema Surface */}
      <div className="relative flex-1 overflow-hidden" onDoubleClick={toggleFullscreen}>
        {playable ? (
          <video
            ref={videoRef}
            src={streamUrl}
            autoPlay
            playsInline
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              if (Number.isFinite(v.duration) && v.duration > 0) setDuration(v.duration);
              if (initialPos > 2 && initialPos < v.duration - 5) v.currentTime = initialPos;
            }}
            onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onEnded={() => {
              saveProgress(duration, duration);
              if (onNextEpisode) onNextEpisode();
            }}
            className="h-full w-full object-contain bg-black"
          >
            <track
              kind="subtitles"
              src={subtitleUrl}
              srcLang="en"
              label="English"
              default={showSubtitles}
            />
          </video>
        ) : (
          <div className="relative h-full w-full overflow-hidden">
            <img
              src={episode?.stillUrl || media.backdropUrl || media.posterUrl}
              alt={media.title}
              className="h-full w-full object-cover transition-transform duration-[4000ms] ease-out"
              style={{
                transform: isPlaying ? `scale(${1.04 + (progressPct / 100) * 0.08})` : 'scale(1.04)',
                filter: isPlaying ? 'brightness(0.76)' : 'brightness(0.45)',
              }}
            />
            <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-black/50" />
            {activeCue ? (
              <div className="pointer-events-none absolute inset-x-0 bottom-28 flex justify-center px-8">
                <p className="max-w-3xl text-center font-display text-xl sm:text-2xl font-medium text-white drop-shadow-[0_2px_12px_rgba(0,0,0,0.95)] bg-black/45 px-5 py-2 rounded-lg backdrop-blur-sm">
                  {activeCue.text}
                </p>
              </div>
            ) : null}
          </div>
        )}

        {/* Top Chrome */}
        <div
          className={`absolute inset-x-0 top-0 flex items-center justify-between gap-6 bg-gradient-to-b from-black/80 via-black/30 to-transparent px-6 py-5 transition-opacity duration-200 ${
            controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center gap-4 min-w-0">
            <button
              type="button"
              onClick={() => {
                saveProgress(currentTime, duration);
                onClose();
              }}
              aria-label="Back to details"
              className="glass-control flex h-10 w-10 items-center justify-center rounded-full border border-white/15 text-white hover:bg-white/15 transition-colors shrink-0"
            >
              <ArrowLeft className="h-4 w-4" />
            </button>
            <div className="min-w-0">
              <h2 className="truncate font-display text-lg font-semibold text-white">{media.title}</h2>
              <div className="flex items-center gap-1.5 text-[12px] text-white/70">
                {episode ? (
                  <>
                    <span>
                      S{episode.seasonNumber} E{episode.episodeNumber}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{episode.title}</span>
                  </>
                ) : (
                  <>
                    <span>{media.year}</span>
                    <span aria-hidden="true">·</span>
                    <span>{media.resolution}</span>
                    <span aria-hidden="true">·</span>
                    <span>{playable ? 'Direct Play (Range)' : 'Subtitle-Synced Preview'}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="hidden sm:flex items-center gap-3 text-[12px] text-white/75">
            {playable ? (
              <div className="flex items-center gap-1 rounded-lg bg-white/10 p-0.5 backdrop-blur-md border border-white/12">
                <button
                  type="button"
                  onClick={() => setStreamMode('direct')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors whitespace-nowrap ${
                    streamMode === 'direct' ? 'bg-white text-[#08090c]' : 'text-white/80 hover:text-white'
                  }`}
                >
                  Direct Play
                </button>
                <button
                  type="button"
                  onClick={() => setStreamMode('transcode')}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors whitespace-nowrap ${
                    streamMode === 'transcode' ? 'bg-white text-[#08090c]' : 'text-white/80 hover:text-white'
                  }`}
                >
                  FFmpeg
                </button>
                {streamMode === 'transcode' ? (
                  <select
                    value={transcodeHeight}
                    aria-label="Transcode resolution"
                    onChange={(e) => setTranscodeHeight(Number(e.target.value))}
                    className="bg-transparent px-1.5 py-0.5 font-mono text-[11px] text-white focus:outline-none"
                  >
                    <option value={1080} className="bg-[#11131a]">1080p</option>
                    <option value={720} className="bg-[#11131a]">720p</option>
                    <option value={480} className="bg-[#11131a]">480p</option>
                  </select>
                ) : null}
              </div>
            ) : null}
            <div className="flex items-center gap-1.5 font-mono">
              <span>{media.videoCodec}</span>
              <span aria-hidden="true">·</span>
              <span>{media.audioCodec}</span>
            </div>
          </div>
        </div>

        {/* Center Play Feedback when paused */}
        {!isPlaying ? (
          <button
            type="button"
            onClick={togglePlay}
            aria-label="Resume playback"
            className="glass-control absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 flex h-18 w-18 items-center justify-center rounded-full border border-white/20 text-white hover:scale-105 transition-transform"
          >
            <Play className="h-7 w-7 fill-current ml-1" />
          </button>
        ) : null}

        {/* Bottom Scrubber & Controls */}
        <div
          className={`absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 via-black/55 to-transparent px-6 pb-6 pt-12 transition-opacity duration-200 ${
            controlsVisible ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Scrubber */}
          <div className="flex items-center gap-3">
            <span className="w-12 text-right font-mono text-[12px] text-white/80 tabular-nums">
              {formatTimecode(currentTime)}
            </span>
            <input
              type="range"
              min={0}
              max={Math.max(1, duration)}
              step={0.1}
              value={currentTime}
              onChange={(e) => {
                const val = Number(e.target.value);
                setCurrentTime(val);
                if (playable && videoRef.current) videoRef.current.currentTime = val;
              }}
              aria-label="Playback position"
              className="ow-scrubber flex-1"
              style={{
                background: `linear-gradient(to right, #f5f6f8 ${progressPct}%, rgba(255,255,255,0.22) ${progressPct}%)`,
                height: 4,
                borderRadius: 9999,
              }}
            />
            <span className="w-12 font-mono text-[12px] text-white/60 tabular-nums">
              {formatTimecode(duration)}
            </span>
          </div>

          <div className="mt-4 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-[#08090c] hover:bg-white/90 transition-colors"
              >
                {isPlaying ? <Pause className="h-4 w-4 fill-current" /> : <Play className="h-4 w-4 fill-current ml-0.5" />}
              </button>
              <button
                type="button"
                onClick={() => seekBy(-10)}
                aria-label="Rewind 10 seconds"
                className="flex h-10 w-10 items-center justify-center rounded-full text-white/85 hover:bg-white/10 hover:text-white transition-colors"
              >
                <RotateCcw className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => seekBy(10)}
                aria-label="Forward 10 seconds"
                className="flex h-10 w-10 items-center justify-center rounded-full text-white/85 hover:bg-white/10 hover:text-white transition-colors"
              >
                <RotateCw className="h-4 w-4" />
              </button>
              {onNextEpisode ? (
                <button
                  type="button"
                  onClick={onNextEpisode}
                  aria-label="Next episode"
                  className="flex h-10 items-center gap-1.5 rounded-full px-3 text-[13px] font-medium text-white/85 hover:bg-white/10 hover:text-white transition-colors"
                >
                  <SkipForward className="h-4 w-4" />
                  <span className="hidden sm:inline whitespace-nowrap">Next</span>
                </button>
              ) : null}

              <div className="ml-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setMuted((prev) => !prev)}
                  aria-label={muted ? 'Unmute' : 'Mute'}
                  className="flex h-9 w-9 items-center justify-center rounded-full text-white/80 hover:bg-white/10 hover:text-white transition-colors"
                >
                  {muted || volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    setMuted(false);
                    setVolume(Number(e.target.value));
                  }}
                  aria-label="Volume"
                  className="ow-scrubber hidden sm:block w-20"
                  style={{
                    background: `linear-gradient(to right, #f5f6f8 ${(muted ? 0 : volume) * 100}%, rgba(255,255,255,0.22) ${(muted ? 0 : volume) * 100}%)`,
                    height: 3,
                    borderRadius: 9999,
                  }}
                />
              </div>
            </div>

            <div className="flex items-center gap-2">
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setSpeedMenuOpen((prev) => !prev)}
                  className="h-9 px-3 rounded-lg font-mono text-[12px] text-white/85 hover:bg-white/10 transition-colors whitespace-nowrap"
                >
                  {playbackRate}×
                </button>
                {speedMenuOpen ? (
                  <div className="glass-surface absolute bottom-11 right-0 squircle border border-white/12 p-1 shadow-xl min-w-[84px]">
                    {[0.75, 1, 1.25, 1.5, 2].map((rate) => (
                      <button
                        key={rate}
                        type="button"
                        onClick={() => {
                          setPlaybackRate(rate);
                          setSpeedMenuOpen(false);
                        }}
                        className={`block w-full rounded-md px-3 py-1.5 text-left font-mono text-[12px] transition-colors ${
                          rate === playbackRate ? 'bg-white text-[#08090c]' : 'text-white/80 hover:bg-white/10'
                        }`}
                      >
                        {rate}×
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => setShowSubtitles((prev) => !prev)}
                aria-label="Toggle subtitles"
                className={`flex h-9 w-9 items-center justify-center rounded-lg transition-colors ${
                  showSubtitles ? 'bg-white/20 text-white' : 'text-white/65 hover:bg-white/10 hover:text-white'
                }`}
              >
                <Subtitles className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                className="flex h-9 w-9 items-center justify-center rounded-lg text-white/80 hover:bg-white/10 hover:text-white transition-colors"
              >
                {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
