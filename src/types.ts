export type UserRole = 'Admin' | 'Member' | 'Guest';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: UserRole;
  maxConcurrentStreams: number;
}

export interface WatchProgress {
  episodeId: string;
  positionSec: number;
  durationSec: number;
  completed: boolean;
}

export interface SubtitleTrack {
  index: number;
  lang: string;
  label: string;
}

export interface MediaItem {
  id: string;
  libraryId: string;
  type: 'movie' | 'series' | 'anime';
  title: string;
  year: number;
  folderPath: string;
  hasPlayableFile: boolean;
  overview: string;
  genres: string[];
  director: string;
  cast: string[];
  rating: number;
  runtimeSec: number;
  fileSize: number;
  videoCodec: string;
  audioCodec: string;
  resolution: string;
  posterUrl: string;
  backdropUrl: string;
  blurhash: string;
  accentColor: string;
  externalIds: Record<string, string>;
  metadataSource: string;
  subtitles: SubtitleTrack[];
  watchCount: number;
  createdAt: string;
  progress: WatchProgress | null;
}

export interface Episode {
  id: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  overview: string;
  airDate: string;
  durationSec: number;
  fileSize: number;
  stillUrl: string;
  hasPlayableFile: boolean;
  subtitles: SubtitleTrack[];
  progress: { positionSec: number; durationSec: number; completed: boolean } | null;
}

export interface MediaDetail extends MediaItem {
  streamToken: string;
  episodes: Episode[];
}

export interface LibraryInfo {
  id: string;
  name: string;
  mediaType: 'movie' | 'series' | 'anime';
  rootPath?: string;
  autoScan?: boolean;
  itemCount: number;
  lastScannedAt?: string | null;
}

export interface DiscoveryItem {
  externalId: string;
  provider: 'local' | 'tvmaze' | 'tmdb' | 'omdb' | 'moviebox';
  type: 'movie' | 'series' | 'anime';
  title: string;
  year: number;
  rating: number;
  overview: string;
  genres: string[];
  posterUrl: string;
  inLibrary: boolean;
  libraryItemId?: string;
}

export interface DownloadJob {
  id: string;
  provider: string;
  mediaType: string;
  title: string;
  year: number;
  seasonNumber: number | null;
  episodeNumber: number | null;
  quality: string;
  targetPath: string;
  status: 'queued' | 'downloading' | 'paused' | 'moving' | 'completed' | 'failed' | 'cancelled';
  bytesDownloaded: number;
  totalBytes: number;
  speedBps: number;
  errorMessage: string;
  retryCount: number;
  createdAt: string;
}

export interface AuditLogRow {
  id: number;
  actor_name: string;
  action: string;
  target: string;
  detail: string;
  level: 'info' | 'warn' | 'error';
  created_at: string;
}
