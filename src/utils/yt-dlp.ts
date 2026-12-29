import {execa} from 'execa';
import {constants as fsConstants, promises as fs} from 'fs';
import {tmpdir} from 'os';
import path from 'path';

const YT_DLP_VERSION_TIMEOUT_MS = 15_000;
const YT_DLP_UPDATE_TIMEOUT_MS = 120_000;
const YT_DLP_EXTRACT_TIMEOUT_MS = 45_000;

interface YtDlpMediaDownload {
  readonly url?: string;
  readonly protocol?: string;
  readonly ext?: string;
  readonly acodec?: string;
  readonly vcodec?: string;
  readonly http_headers?: Record<string, string | null | undefined>;
  readonly available_at?: number;
}

interface YtDlpResponse extends YtDlpMediaDownload {
  readonly is_live?: boolean;
  readonly live_status?: string;
  readonly requested_downloads?: readonly YtDlpMediaDownload[];
}

export interface SoundCloudMetadata {
  readonly title?: string;
  readonly uploader?: string;
  readonly artist?: string;
  readonly duration?: number;
  readonly webpage_url?: string;
  readonly url?: string;
  readonly thumbnail?: string;
  readonly entries?: ReadonlyArray<SoundCloudMetadata | null>;
}

export interface YtDlpMediaSource {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly isLive: boolean;
  // Unix seconds before which the site rejects the URL (yt-dlp sleeps until then before downloading).
  readonly availableAt?: number;
}

export interface YtDlpUpdateResult {
  readonly beforeVersion: string | null;
  readonly afterVersion: string | null;
  readonly updated: boolean;
  readonly skipped: boolean;
  readonly updateSucceeded: boolean;
  readonly error?: string;
}

export type YtDlpMediaUnavailableReason = 'age-restricted' | 'unavailable';

// A verification challenge applies to the session. Skipping the track or
// retrying a different format cannot satisfy it.
export class YouTubeVerificationError extends Error {
  constructor() {
    super('YouTube requires verification. Ask the bot owner to check YouTube access, then try /resume.');
    this.name = 'YouTubeVerificationError';
  }
}

const isYouTubeVerification = (detail: string) => /sign in to confirm you(?:['’]re| are) not a bot/i.test(detail);

export class YtDlpMediaUnavailableError extends Error {
  readonly reason: YtDlpMediaUnavailableReason;

  constructor(message: string, reason: YtDlpMediaUnavailableReason = 'unavailable') {
    super(message);
    this.name = 'YtDlpMediaUnavailableError';
    this.reason = reason;
  }
}

const getMediaUnavailableReason = (detail: string): YtDlpMediaUnavailableReason | null => {
  if (/sign in to confirm your age/i.test(detail)) {
    return 'age-restricted';
  }

  return [
    /this video is not available/i,
    /video unavailable/i,
    /private video/i,
    /video has been removed/i,
    /members-only content/i,
    /this track is not available/i,
    /DRM protected/i,
    /\[soundcloud\][\s\S]*HTTP Error (404|410)\b/i,
  ].some(pattern => pattern.test(detail))
    ? 'unavailable'
    : null;
};

const firstNonEmpty = (...values: Array<string | undefined>) => values
  .map(value => value?.trim())
  .find((value): value is string => Boolean(value));

const withTemporaryCookies = async <T>(operation: (cookiesPath?: string) => Promise<T>, enabled = true): Promise<T> => {
  const configuredCookiesPath = enabled ? firstNonEmpty(process.env.YT_DLP_COOKIES_PATH) : undefined;
  if (!configuredCookiesPath) {
    return operation();
  }

  const temporaryDirectory = await fs.mkdtemp(path.join(tmpdir(), 'muse-yt-dlp-'));
  const temporaryCookiesPath = path.join(temporaryDirectory, 'youtube-cookies.txt');

  try {
    await fs.chmod(temporaryDirectory, 0o700);
    await fs.copyFile(configuredCookiesPath, temporaryCookiesPath, fsConstants.COPYFILE_EXCL);
    await fs.chmod(temporaryCookiesPath, 0o600);

    return await operation(temporaryCookiesPath);
  } finally {
    await fs.rm(temporaryDirectory, {recursive: true, force: true});
  }
};

export const getExecutable = () => {
  const configuredPath = firstNonEmpty(process.env.YT_DLP_PATH, process.env.MUSE_BUNDLED_YT_DLP_PATH);

  return configuredPath ?? 'yt-dlp';
};

const getExecaErrorMessage = (error: unknown) => {
  if (isExecaError(error)) {
    const stderr = error.stderr?.trim();

    return stderr ? stderr : (error.shortMessage ?? 'Unknown yt-dlp error');
  }

  return error instanceof Error ? error.message : 'Unknown yt-dlp error';
};

const normalizeHeaders = (headers?: Record<string, string | null | undefined>) => {
  const normalizedEntries = Object.entries(headers ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '');

  return Object.fromEntries(normalizedEntries);
};

const isExecaError = (error: unknown): error is {stderr?: string; shortMessage?: string} => (
  typeof error === 'object'
  && error !== null
  && ('stderr' in error || 'shortMessage' in error)
);

const toYouTubeWatchUrl = (videoIdOrUrl: string) => videoIdOrUrl.length === 11
  ? `https://www.youtube.com/watch?v=${videoIdOrUrl}`
  : videoIdOrUrl;

export const getYtDlpVersion = async (): Promise<string> => {
  const {stdout} = await execa(getExecutable(), ['--version'], {
    timeout: YT_DLP_VERSION_TIMEOUT_MS,
  });

  return stdout.trim();
};

const pathExists = async (candidatePath: string, mode = fsConstants.F_OK) => {
  try {
    await fs.access(candidatePath, mode);
    return true;
  } catch {
    return false;
  }
};

const hasPathSeparator = (candidatePath: string) => candidatePath.includes('/') || candidatePath.includes('\\');

const getCommandCandidates = (command: string) => {
  if (process.platform !== 'win32' || path.extname(command)) {
    return [command];
  }

  const executableExtensions = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean)
    .map(extension => `${command}${extension.toLowerCase()}`);

  return [command, ...executableExtensions];
};

const findExecutableOnPath = async (command: string) => {
  const directories = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean);

  for (const directory of directories) {
    for (const candidate of getCommandCandidates(command)) {
      const candidatePath = path.join(directory, candidate);
      // eslint-disable-next-line no-await-in-loop
      if (await pathExists(candidatePath, fsConstants.X_OK)) {
        return candidatePath;
      }
    }
  }

  return null;
};

const resolveExecutablePath = async () => {
  const executable = getExecutable();

  if (path.isAbsolute(executable)) {
    return executable;
  }

  if (hasPathSeparator(executable)) {
    return path.resolve(executable);
  }

  return findExecutableOnPath(executable);
};

const getPythonExecutableForYtDlp = async () => {
  const executable = await resolveExecutablePath();
  if (!executable) {
    return null;
  }

  const realExecutable = await fs.realpath(executable);
  const binDirectory = path.dirname(realExecutable);
  const pythonExecutable = path.join(binDirectory, process.platform === 'win32' ? 'python.exe' : 'python');

  return (await pathExists(pythonExecutable)) ? pythonExecutable : null;
};

const updateWithPip = async () => {
  const pythonExecutable = await getPythonExecutableForYtDlp();
  if (!pythonExecutable) {
    return false;
  }

  await execa(pythonExecutable, [
    '-m',
    'pip',
    'install',
    '--disable-pip-version-check',
    '--no-input',
    '--upgrade',
    'yt-dlp[default]',
  ], {
    env: {
      PIP_DISABLE_PIP_VERSION_CHECK: '1',
      PIP_NO_INPUT: '1',
    },
    timeout: YT_DLP_UPDATE_TIMEOUT_MS,
  });
  return true;
};

const updateWithYtDlpSelfUpdate = async () => {
  await execa(getExecutable(), ['-U'], {
    timeout: YT_DLP_UPDATE_TIMEOUT_MS,
  });
  return true;
};

const joinErrors = (errors: string[]) => errors.length > 0 ? errors.join('; ') : undefined;

export const updateYtDlp = async (): Promise<YtDlpUpdateResult> => {
  let beforeVersion: string | null = null;
  try {
    beforeVersion = await getYtDlpVersion();
  } catch {
    // If version probing fails, still try the configured updater below.
  }

  const errors: string[] = [];
  let attemptedUpdate = false;
  let updateSucceeded = false;

  try {
    const didAttemptUpdate = await updateWithPip();
    if (didAttemptUpdate) {
      attemptedUpdate = true;
      updateSucceeded = true;
    }
  } catch (error: unknown) {
    attemptedUpdate = true;
    errors.push(getExecaErrorMessage(error));
  }

  if (!updateSucceeded) {
    try {
      await updateWithYtDlpSelfUpdate();
      attemptedUpdate = true;
      updateSucceeded = true;
    } catch (error: unknown) {
      attemptedUpdate = true;
      errors.push(getExecaErrorMessage(error));
    }
  }

  let afterVersion: string | null = null;
  try {
    afterVersion = await getYtDlpVersion();
  } catch (error: unknown) {
    const updateErrors = updateSucceeded ? [] : errors;

    return {
      beforeVersion,
      afterVersion,
      updated: false,
      skipped: !attemptedUpdate,
      updateSucceeded,
      error: joinErrors([...updateErrors, getExecaErrorMessage(error)]),
    };
  }

  const error = updateSucceeded ? undefined : joinErrors(errors);

  return {
    beforeVersion,
    afterVersion,
    updated: beforeVersion !== null && beforeVersion !== afterVersion,
    skipped: !attemptedUpdate,
    updateSucceeded,
    error,
  };
};

const extractMedia = async (url: string, playlistLimit?: number, useYouTubeCookies = true): Promise<YtDlpResponse & SoundCloudMetadata> => {
  try {
    return await withTemporaryCookies(async cookiesPath => {
      const args = [
        '--dump-single-json',
        ...(playlistLimit === undefined ? ['--no-playlist'] : ['--flat-playlist', '--playlist-end', String(playlistLimit)]),
        // Listed media formats can still return 403; validate playback URLs before handing them to FFmpeg.
        ...(playlistLimit === undefined ? ['--check-formats'] : []),
        '--skip-download',
        '--no-warnings',
        '--no-cache-dir',
        '--js-runtimes',
        'node',
        '-f',
        'bestaudio/best',
        '-S',
        'proto:https',
      ];

      if (cookiesPath) {
        args.push('--cookies', cookiesPath);
      }

      args.push(url);

      let stdout: string;
      try {
        ({stdout} = await execa(getExecutable(), args, {
          timeout: YT_DLP_EXTRACT_TIMEOUT_MS,
        }));
      } catch (error: unknown) {
        if (playlistLimit !== undefined
          || !isExecaError(error)
          || (useYouTubeCookies && isYouTubeVerification(getExecaErrorMessage(error)))
          || !/Requested format is not available/i.test(error.stderr ?? '')) {
          throw error;
        }

        // Format probes discard the underlying HTTP status. Resolve once without
        // probing so FFmpeg can still distinguish deleted media from a temporary failure.
        const fallbackArgs = args.map(arg => arg === '--check-formats' ? '--no-check-formats' : arg);
        ({stdout} = await execa(getExecutable(), fallbackArgs, {
          timeout: YT_DLP_EXTRACT_TIMEOUT_MS,
        }));
      }

      return JSON.parse(stdout) as YtDlpResponse & SoundCloudMetadata;
    }, useYouTubeCookies);
  } catch (error: unknown) {
    if (isExecaError(error)) {
      if (useYouTubeCookies && isYouTubeVerification(getExecaErrorMessage(error))) {
        throw new YouTubeVerificationError();
      }

      const detail = error.stderr?.trim() ?? error.shortMessage ?? 'Unknown yt-dlp error';
      const extractionError = `yt-dlp failed to extract media: ${detail}`;

      const unavailableReason = getMediaUnavailableReason(detail);
      if (unavailableReason) {
        throw new YtDlpMediaUnavailableError(extractionError, unavailableReason);
      }

      throw new Error(extractionError);
    }

    if (error instanceof SyntaxError) {
      throw new Error('yt-dlp returned an invalid response.');
    }

    throw error;
  }
};

const toMediaSource = (response: YtDlpResponse): YtDlpMediaSource => {
  const download = response.requested_downloads?.at(0) ?? response;

  if (!download.url || 'entries' in response) {
    throw new Error('yt-dlp did not return a playable media URL.');
  }

  return {
    url: download.url,
    headers: normalizeHeaders(download.http_headers ?? response.http_headers),
    isLive: Boolean(response.is_live ?? (response.live_status === 'is_live')),
    availableAt: download.available_at ?? response.available_at,
  };
};

export const getYouTubeMediaSource = async (videoIdOrUrl: string): Promise<YtDlpMediaSource> => (
  toMediaSource(await extractMedia(toYouTubeWatchUrl(videoIdOrUrl)))
);

export const getSoundCloudMetadata = async (url: string, playlistLimit: number): Promise<SoundCloudMetadata> => (
  extractMedia(url, Math.max(1, Math.floor(playlistLimit)), false)
);

export const getSoundCloudMediaSource = async (url: string): Promise<YtDlpMediaSource> => (
  toMediaSource(await extractMedia(url, undefined, false))
);
