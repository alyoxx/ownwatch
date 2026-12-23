import { useRef, useState } from 'react';
import { ArrowLeft, Play, Upload, Check } from 'lucide-react';
import type { AuthUser, Episode, MediaDetail } from '../types';
import { apiFetch, formatBytes, formatDuration } from '../lib/api';
import { Artwork } from './Artwork';

interface MediaDetailViewProps {
  media: MediaDetail;
  user: AuthUser;
  onBack: () => void;
  onPlay: (episode: Episode | null) => void;
  onRefresh: () => void;
}

export function MediaDetailView({ media, user, onBack, onPlay, onRefresh }: MediaDetailViewProps) {
  const seasons = Array.from(new Set(media.episodes.map((e) => e.seasonNumber))).sort((a, b) => a - b);
  const [activeSeason, setActiveSeason] = useState(seasons[0] || 1);
  const [uploading, setUploading] = useState(false);
  const [uploadNote, setUploadNote] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const visibleEpisodes = media.episodes.filter((e) => e.seasonNumber === activeSeason);
  const resumeEpisode =
    media.episodes.find((e) => e.id === media.progress?.episodeId) || media.episodes[0] || null;
  const hasResume = Boolean(media.progress && !media.progress.completed && media.progress.positionSec > 10);

  const handleFileAttach = async (file: File) => {
    setUploading(true);
    setUploadNote('');
    try {
      const targetEpId = resumeEpisode?.id || '';
      const q = `?filename=${encodeURIComponent(file.name)}${targetEpId ? `&episodeId=${encodeURIComponent(targetEpId)}` : ''}`;
      await apiFetch(`/api/media/${encodeURIComponent(media.id)}/upload-file${q}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: file,
      });
      setUploadNote(`Attached ${file.name} for Direct Play streaming.`);
      onRefresh();
    } catch (err: unknown) {
      setUploadNote(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="min-h-screen pb-24">
      {/* Backdrop Hero */}
      <section className="relative w-full min-h-[62vh] flex items-end overflow-hidden">
        <div className="absolute inset-0">
          <Artwork
            src={media.backdropUrl || media.posterUrl}
            alt={media.title}
            accentColor={media.accentColor}
            aspectClassName="h-full w-full"
            priority
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#08090c] via-[#08090c]/55 to-[#08090c]/30" />
          <div className="absolute inset-0 bg-gradient-to-r from-[#08090c]/90 via-[#08090c]/40 to-transparent" />
        </div>

        <div className="relative z-10 w-full max-w-[1360px] mx-auto px-6 md:px-10 pt-24 pb-12">
          <button
            type="button"
            onClick={onBack}
            className="mb-8 inline-flex items-center gap-2 text-[13px] font-medium text-white/75 hover:text-white transition-colors"
          >
            <ArrowLeft className="h-4 w-4" />
            <span>Back</span>
          </button>

          <div className="max-w-2xl">
            <h1 className="font-display text-[clamp(2.25rem,4.5vw,3.75rem)] font-semibold leading-[1.06] tracking-[-0.025em] text-[#f5f6f8]">
              {media.title}
            </h1>

            <div className="mt-4 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-[#c7cdd8] tabular-nums">
              <span>{media.year}</span>
              <span aria-hidden="true">·</span>
              <span className="capitalize">{media.type}</span>
              {media.genres.length > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{media.genres.join(', ')}</span>
                </>
              ) : null}
              {media.runtimeSec > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{formatDuration(media.runtimeSec)}</span>
                </>
              ) : null}
              {media.rating > 0 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{media.rating.toFixed(1)}</span>
                </>
              ) : null}
            </div>

            <p className="mt-5 text-[15px] leading-[1.65] text-[#c7cdd8]/90 max-w-[62ch]">
              {media.overview}
            </p>

            <div className="mt-7 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onPlay(resumeEpisode)}
                className="inline-flex items-center gap-2.5 squircle-sm bg-[#f5f6f8] px-6 py-3 text-[14px] font-semibold text-[#08090c] hover:bg-white transition-colors whitespace-nowrap shrink-0"
              >
                <Play className="h-4 w-4 fill-current" />
                <span>
                  {hasResume
                    ? resumeEpisode
                      ? `Resume S${resumeEpisode.seasonNumber} E${resumeEpisode.episodeNumber}`
                      : 'Resume'
                    : 'Play'}
                </span>
              </button>

              {user.role === 'Admin' ? (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".mp4,.webm,.mov,.m4v,.mkv,.srt,.vtt"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleFileAttach(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                    className="glass-control inline-flex items-center gap-2 squircle-sm border border-white/14 px-5 py-3 text-[14px] font-medium text-[#f5f6f8] hover:bg-white/12 transition-colors whitespace-nowrap shrink-0 disabled:opacity-60"
                  >
                    <Upload className="h-4 w-4" />
                    <span>{uploading ? 'Staging…' : 'Attach Local File'}</span>
                  </button>
                </>
              ) : null}
            </div>

            {uploadNote ? (
              <p className="mt-3 text-[13px] text-[#9ec2ff]">{uploadNote}</p>
            ) : null}
          </div>
        </div>
      </section>

      {/* Details & Episodes */}
      <div className="max-w-[1360px] mx-auto px-6 md:px-10 mt-6 space-y-12">
        {/* Technical & Credits Hairline Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-6 border-y border-white/10 py-6 text-[13px]">
          <div>
            <div className="text-[#697282]">Director</div>
            <div className="mt-1 text-[#f5f6f8]">{media.director || '—'}</div>
          </div>
          <div>
            <div className="text-[#697282]">Direct Play Stream</div>
            <div className="mt-1 font-mono text-[#f5f6f8] tabular-nums">
              {media.resolution} · {media.videoCodec}
            </div>
          </div>
          <div>
            <div className="text-[#697282]">Metadata Source</div>
            <div className="mt-1 capitalize text-[#f5f6f8]">
              {media.metadataSource}
              {media.externalIds?.imdb ? ` · ${media.externalIds.imdb}` : ''}
            </div>
          </div>
          <div>
            <div className="text-[#697282]">Library Footprint</div>
            <div className="mt-1 font-mono text-[#f5f6f8] tabular-nums">
              {formatBytes(media.fileSize)} · {media.audioCodec}
            </div>
          </div>
        </div>

        {/* Episodes Picker */}
        {seasons.length > 0 ? (
          <section>
            <div className="flex flex-wrap items-center justify-between gap-4 mb-6">
              <h2 className="font-display text-2xl font-semibold text-[#f5f6f8]">Episodes</h2>
              <div className="flex items-center gap-1 rounded-lg bg-[#11131a] p-1 border border-white/8">
                {seasons.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setActiveSeason(s)}
                    className={`px-3.5 py-1.5 text-[13px] font-medium rounded-md transition-colors whitespace-nowrap ${
                      activeSeason === s
                        ? 'bg-white/12 text-[#f5f6f8]'
                        : 'text-[#98a0ae] hover:text-white'
                    }`}
                  >
                    Season {s}
                  </button>
                ))}
              </div>
            </div>

            <div className="divide-y divide-white/8 border-y border-white/8">
              {visibleEpisodes.map((ep) => {
                const epPct =
                  ep.progress && ep.progress.durationSec > 0
                    ? Math.min(100, Math.round((ep.progress.positionSec / ep.progress.durationSec) * 100))
                    : 0;
                return (
                  <button
                    key={ep.id}
                    type="button"
                    onClick={() => onPlay(ep)}
                    className="group flex w-full items-center gap-5 py-4 text-left hover:bg-white/[0.03] px-2 -mx-2 rounded-xl transition-colors"
                  >
                    <div className="relative w-32 sm:w-40 shrink-0 squircle-sm overflow-hidden">
                      <Artwork
                        src={ep.stillUrl}
                        alt={ep.title}
                        accentColor={media.accentColor}
                        aspectClassName="aspect-[16/9]"
                      />
                      <div className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 group-hover:opacity-100 transition-opacity">
                        <Play className="h-5 w-5 fill-white text-white" />
                      </div>
                      {epPct > 0 ? (
                        <div className="absolute inset-x-0 bottom-0 h-1 bg-white/25">
                          <div className="h-full bg-white" style={{ width: `${epPct}%` }} />
                        </div>
                      ) : null}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[12px] text-[#98a0ae] tabular-nums">
                          E{String(ep.episodeNumber).padStart(2, '0')}
                        </span>
                        <h3 className="truncate font-display text-[15px] font-medium text-[#f5f6f8]">
                          {ep.title}
                        </h3>
                        {ep.progress?.completed ? (
                          <Check className="h-3.5 w-3.5 text-[#9ec2ff] shrink-0" aria-label="Completed" />
                        ) : null}
                      </div>
                      <p className="mt-1 text-[13px] leading-relaxed text-[#98a0ae] line-clamp-2">
                        {ep.overview}
                      </p>
                      <div className="mt-1.5 flex items-center gap-2 text-[12px] text-[#697282] tabular-nums">
                        <span>{formatDuration(ep.durationSec)}</span>
                        {ep.airDate ? (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>{ep.airDate}</span>
                          </>
                        ) : null}
                        <span aria-hidden="true">·</span>
                        <span>{ep.hasPlayableFile ? 'Ready to stream' : 'Preview ready'}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Cast & Path */}
        <section className="grid grid-cols-1 md:grid-cols-2 gap-8 text-[13px] text-[#98a0ae]">
          {media.cast.length > 0 ? (
            <div>
              <h3 className="font-display text-[15px] font-medium text-[#f5f6f8] mb-2">Cast</h3>
              <p>{media.cast.join(' · ')}</p>
            </div>
          ) : null}
          <div>
            <h3 className="font-display text-[15px] font-medium text-[#f5f6f8] mb-2">Filesystem Location</h3>
            <p className="font-mono text-[12px] break-all text-[#98a0ae]">{media.folderPath}</p>
            <p className="mt-1.5 text-[12px] text-[#697282]">
              Subtitles stream on the fly from `.srt` to WebVTT with zero temporary files written.
            </p>
          </div>
        </section>
      </div>
    </div>
  );
}
