import 'reflect-metadata';
import {promises as fs} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const dependencyMocks = vi.hoisted(() => ({
  arrayShuffle: vi.fn((items: unknown[]) => items),
  buildQueueEmbed: vi.fn(() => ({title: 'queue'})),
  buildPlayingMessageEmbed: vi.fn(() => ({title: 'playing'})),
  createAudioPlayer: vi.fn(),
  createAudioResource: vi.fn(),
  entersState: vi.fn(),
  execa: vi.fn(),
  getGuildSettings: vi.fn(),
  getMemberVoiceChannel: vi.fn(),
  getMostPopularVoiceChannel: vi.fn(),
  got: vi.fn(),
  joinVoiceChannel: vi.fn(),
}));

vi.mock('array-shuffle', () => ({
  default: dependencyMocks.arrayShuffle,
}));

vi.mock('got', () => ({
  default: dependencyMocks.got,
}));

vi.mock('execa', () => ({
  execa: dependencyMocks.execa,
}));

vi.mock('@discordjs/voice', () => ({
  AudioPlayerStatus: {Idle: 'idle'},
  VoiceConnectionDisconnectReason: {WebSocketClose: 'websocket-close'},
  VoiceConnectionStatus: {
    Connecting: 'connecting',
    Disconnected: 'disconnected',
    Ready: 'ready',
    Signalling: 'signalling',
  },
  StreamType: {WebmOpus: 'webm-opus'},
  createAudioPlayer: dependencyMocks.createAudioPlayer,
  createAudioResource: dependencyMocks.createAudioResource,
  entersState: dependencyMocks.entersState,
  joinVoiceChannel: dependencyMocks.joinVoiceChannel,
}));

vi.mock('../src/services/file-cache.js', () => ({
  default: class {},
}));

vi.mock('../src/utils/build-embed.js', () => ({
  buildQueueEmbed: dependencyMocks.buildQueueEmbed,
  buildPlayingMessageEmbed: dependencyMocks.buildPlayingMessageEmbed,
}));

vi.mock('../src/utils/get-guild-settings.js', () => ({
  getGuildSettings: dependencyMocks.getGuildSettings,
}));

vi.mock('../src/utils/channels.js', () => ({
  getMemberVoiceChannel: dependencyMocks.getMemberVoiceChannel,
  getMostPopularVoiceChannel: dependencyMocks.getMostPopularVoiceChannel,
}));

import Play from '../src/commands/play.js';
import Resume from '../src/commands/resume.js';
import AddQueryToQueue from '../src/services/add-query-to-queue.js';
import Player, {FfmpegMediaUnavailableError, MediaSource, QueuedSong, SongMetadata, STATUS} from '../src/services/player.js';
import {getYouTubeMediaSource, YouTubeVerificationError, YtDlpMediaUnavailableError} from '../src/utils/yt-dlp.js';

const GUILD_ID = 'guild-id';
const ORIGINAL_YT_DLP_COOKIES_PATH = process.env.YT_DLP_COOKIES_PATH;
const ORIGINAL_YT_DLP_PATH = process.env.YT_DLP_PATH;
const VALID_MEDIA_RESPONSE = JSON.stringify({
  url: 'https://media.example/audio.webm',
  http_headers: {'User-Agent': 'Muse test'},
  is_live: false,
});

type FakeAudioPlayer = ReturnType<typeof makeAudioPlayer>;

const makeAudioPlayer = () => {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  const audioPlayer = {
    emit: (event: string, ...args: unknown[]) => {
      for (const handler of handlers.get(event) ?? []) {
        handler(...args);
      }
    },
    listeners: vi.fn((event: string) => handlers.get(event) ?? []),
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
      return audioPlayer;
    }),
    pause: vi.fn(),
    play: vi.fn(),
    stop: vi.fn(),
    unpause: vi.fn(),
  };

  return audioPlayer;
};

const makeVoiceConnection = () => ({
  destroy: vi.fn(),
  on: vi.fn(),
  receiver: {speaking: {on: vi.fn()}},
  rejoin: vi.fn(),
  rejoinAttempts: 0,
  state: {status: 'ready'},
  subscribe: vi.fn(),
});

const makeReadyPlayer = () => {
  const player = new Player({} as never, GUILD_ID);
  const voiceConnection = makeVoiceConnection();
  const getStream = vi.fn().mockResolvedValue(Readable.from([]));
  player.voiceConnection = voiceConnection as never;
  Object.assign(player, {getStream});

  return {getStream, player, voiceConnection};
};

const makeProductionStreamPlayer = () => {
  const fileCache = {
    getEntryFor: vi.fn().mockResolvedValue({generation: 'cached-generation', path: '/cached/audio.webm'}),
  };
  const player = new Player(fileCache as never, GUILD_ID);
  const voiceConnection = makeVoiceConnection();
  const createReadStream = vi.fn().mockResolvedValue(Readable.from([]));
  player.voiceConnection = voiceConnection as never;
  Object.assign(player, {createReadStream});

  return {createReadStream, player, voiceConnection};
};

const makeDeferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise;
  });

  return {promise, resolve};
};

const flushAsyncWork = async () => {
  for (let index = 0; index < 12; index++) {
    // Flush chained async idle-handler work without advancing timers.
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

const getPrivatePlayer = (player: Player) => player as unknown as {
  audioPlayer: FakeAudioPlayer | null;
  onAudioPlayerIdle(oldState: object, newState: {status: string}): Promise<void>;
};

const makeSong = (title: string, overrides: Partial<SongMetadata> = {}): SongMetadata => ({
  title,
  artist: 'Artist',
  url: title.toLowerCase().replaceAll(' ', '-'),
  length: 100,
  offset: 0,
  playlist: null,
  isLive: false,
  thumbnailUrl: null,
  source: MediaSource.Youtube,
  ...overrides,
});

const makeQueuedSong = (title: string): QueuedSong => ({
  ...makeSong(title),
  addedInChannelId: 'text-channel-id',
  requestedBy: 'requester-id',
});

const makeAutocompleteHarness = (query: string, spotify?: object) => {
  const cache = {
    wrap: vi.fn(async (operation: (...args: unknown[]) => Promise<unknown>, ...args: unknown[]) => (
      operation(...args.slice(0, -1))
    )),
  };
  const interaction = {
    options: {getString: vi.fn(() => query)},
    respond: vi.fn().mockResolvedValue(undefined),
  };
  const command = new Play(spotify ? {spotify} as never : undefined as never, cache as never, {} as never);

  return {cache, command, interaction};
};

const makeQueueInteraction = () => ({
  guild: {id: GUILD_ID},
  member: {user: {id: 'requester-id'}},
  channel: {id: 'text-channel-id'},
  deferReply: vi.fn().mockResolvedValue(undefined),
  editReply: vi.fn().mockResolvedValue(undefined),
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.YT_DLP_COOKIES_PATH;
  process.env.YT_DLP_PATH = '/fake/yt-dlp';
  dependencyMocks.arrayShuffle.mockImplementation((items: unknown[]) => items);
  dependencyMocks.createAudioPlayer.mockImplementation(makeAudioPlayer);
  dependencyMocks.createAudioResource.mockImplementation((sourceStream: Readable) => ({
    sourceStream,
    volume: {setVolume: vi.fn()},
  }));
  dependencyMocks.entersState.mockResolvedValue(undefined);
  dependencyMocks.execa.mockResolvedValue({stdout: VALID_MEDIA_RESPONSE});
  dependencyMocks.getGuildSettings.mockResolvedValue({
    playlistLimit: 50,
    queueAddResponseEphemeral: false,
    secondsToWaitAfterQueueEmpties: 0,
  });
  dependencyMocks.getMemberVoiceChannel.mockReturnValue([{id: 'voice-channel-id'}]);
  dependencyMocks.getMostPopularVoiceChannel.mockReturnValue([{id: 'fallback-channel-id'}]);
});

afterEach(() => {
  if (ORIGINAL_YT_DLP_COOKIES_PATH === undefined) {
    delete process.env.YT_DLP_COOKIES_PATH;
  } else {
    process.env.YT_DLP_COOKIES_PATH = ORIGINAL_YT_DLP_COOKIES_PATH;
  }

  if (ORIGINAL_YT_DLP_PATH === undefined) {
    delete process.env.YT_DLP_PATH;
  } else {
    process.env.YT_DLP_PATH = ORIGINAL_YT_DLP_PATH;
  }
});

describe('PLAY-06 autocomplete preservation', () => {
  it.each([
    ['', 'blank input'],
    ['   ', 'whitespace input'],
    ['https://www.youtube.com/watch?v=abcdefghijk', 'HTTP URL'],
    ['spotify:track:track-id', 'Spotify URL'],
  ])('returns no suggestions for %s (%s)', async query => {
    const {cache, command, interaction} = makeAutocompleteHarness(query);

    await command.handleAutocompleteInteraction(interaction as never);

    expect(interaction.respond).toHaveBeenCalledWith([]);
    expect(cache.wrap).not.toHaveBeenCalled();
    expect(dependencyMocks.got).not.toHaveBeenCalled();
  });

  it('treats unsupported custom schemes as free-text autocomplete queries', async () => {
    const json = vi.fn().mockResolvedValue(['Queen:Bohemian Rhapsody', ['Bohemian Rhapsody Queen']]);
    dependencyMocks.got.mockReturnValue({json});
    const {cache, command, interaction} = makeAutocompleteHarness('  Queen:Bohemian Rhapsody  ');

    await command.handleAutocompleteInteraction(interaction as never);

    expect(interaction.respond).toHaveBeenCalledWith([
      {name: 'YouTube: Bohemian Rhapsody Queen', value: 'Bohemian Rhapsody Queen'},
    ]);
    expect(cache.wrap).toHaveBeenCalledWith(
      expect.any(Function),
      'Queen:Bohemian Rhapsody',
      undefined,
      10,
      {expiresIn: 3600, key: 'autocomplete:Queen:Bohemian Rhapsody'},
    );
  });

  it('deduplicates Spotify albums before allocating slots so available tracks fill the ten-result cap', async () => {
    dependencyMocks.got.mockReturnValue({
      json: vi.fn().mockResolvedValue(['mix', Array.from({length: 10}, (_, index) => `YouTube ${index + 1}`)]),
    });
    const album = (id: string) => ({id, name: 'Duplicate Album', artists: [{name: 'Album Artist'}]});
    const track = (index: number) => ({
      id: `track-${index}`,
      name: `Track ${index}`,
      artists: [{name: `Track Artist ${index}`}],
    });
    const spotify = {
      search: vi.fn().mockResolvedValue({
        body: {
          albums: {items: [album('album-1'), album('album-duplicate')]},
          tracks: {items: [
            track(1),
            {...track(1), id: 'duplicate-track-id'},
            track(2),
            track(3),
            track(4),
          ]},
        },
      }),
    };
    const {command, interaction} = makeAutocompleteHarness('mix', spotify);

    await command.handleAutocompleteInteraction(interaction as never);

    const choices = interaction.respond.mock.calls[0][0] as Array<{name: string; value: string}>;
    expect(choices).toHaveLength(10);
    expect(choices.filter(choice => choice.value.startsWith('spotify:album:'))).toHaveLength(1);
    expect(choices.filter(choice => choice.value.startsWith('spotify:track:'))).toHaveLength(4);
    expect(new Set(choices.map(choice => choice.name)).size).toBe(10);
  });

  it('fills the Spotify half from unique albums when no tracks are available', async () => {
    dependencyMocks.got.mockReturnValue({
      json: vi.fn().mockResolvedValue(['albums', Array.from({length: 10}, (_, index) => `YouTube ${index + 1}`)]),
    });
    const albums = Array.from({length: 5}, (_, index) => ({
      id: `album-${index + 1}`,
      name: `Album ${index + 1}`,
      artists: [{name: `Album Artist ${index + 1}`}],
    }));
    const spotify = {
      search: vi.fn().mockResolvedValue({
        body: {
          albums: {items: [...albums, {...albums[0], id: 'duplicate-album-id'}]},
          tracks: {items: []},
        },
      }),
    };
    const {command, interaction} = makeAutocompleteHarness('albums', spotify);

    await command.handleAutocompleteInteraction(interaction as never);

    const choices = interaction.respond.mock.calls[0][0] as Array<{name: string; value: string}>;
    expect(choices).toHaveLength(10);
    expect(choices.filter(choice => choice.value.startsWith('spotify:album:'))).toHaveLength(5);
    expect(choices.filter(choice => choice.value.startsWith('spotify:track:'))).toHaveLength(0);
    expect(choices.filter(choice => choice.name.startsWith('YouTube:'))).toHaveLength(5);
    expect(new Set(choices.map(choice => choice.name)).size).toBe(10);
  });

  it('backfills a track-short mixed distribution with remaining unique albums', async () => {
    dependencyMocks.got.mockReturnValue({
      json: vi.fn().mockResolvedValue(['mixed', Array.from({length: 10}, (_, index) => `YouTube ${index + 1}`)]),
    });
    const albums = Array.from({length: 3}, (_, index) => ({
      id: `album-${index + 1}`,
      name: `Album ${index + 1}`,
      artists: [{name: `Album Artist ${index + 1}`}],
    }));
    const tracks = Array.from({length: 2}, (_, index) => ({
      id: `track-${index + 1}`,
      name: `Track ${index + 1}`,
      artists: [{name: `Track Artist ${index + 1}`}],
    }));
    const spotify = {
      search: vi.fn().mockResolvedValue({
        body: {
          albums: {items: [...albums, {...albums[0], id: 'duplicate-album-id'}]},
          tracks: {items: [...tracks, {...tracks[0], id: 'duplicate-track-id'}]},
        },
      }),
    };
    const {command, interaction} = makeAutocompleteHarness('mixed', spotify);

    await command.handleAutocompleteInteraction(interaction as never);

    const choices = interaction.respond.mock.calls[0][0] as Array<{name: string; value: string}>;
    expect(choices).toHaveLength(10);
    expect(choices.filter(choice => choice.value.startsWith('spotify:album:'))).toHaveLength(3);
    expect(choices.filter(choice => choice.value.startsWith('spotify:track:'))).toHaveLength(2);
    expect(choices.filter(choice => choice.name.startsWith('YouTube:'))).toHaveLength(5);
    expect(new Set(choices.map(choice => choice.name)).size).toBe(10);
  });

  it('degrades to the capped YouTube-only result set when Spotify autocomplete fails', async () => {
    dependencyMocks.got.mockReturnValue({
      json: vi.fn().mockResolvedValue(['mix', Array.from({length: 12}, (_, index) => `YouTube ${index + 1}`)]),
    });
    const spotifyError = new Error('Spotify unavailable');
    const spotify = {search: vi.fn().mockRejectedValue(spotifyError)};
    const {command, interaction} = makeAutocompleteHarness('mix', spotify);

    await command.handleAutocompleteInteraction(interaction as never);

    const choices = interaction.respond.mock.calls[0][0] as Array<{name: string; value: string}>;
    expect(choices).toHaveLength(10);
    expect(choices).toEqual(Array.from({length: 10}, (_, index) => ({
      name: `YouTube: YouTube ${index + 1}`,
      value: `YouTube ${index + 1}`,
    })));
    expect(spotify.search).toHaveBeenCalledWith('mix', ['album', 'track'], {limit: 10});
  });
});

describe('PLAY-09 shuffled additions preservation', () => {
  it.each([false, true])('shuffles only the resolved batch and removes duplicates (duplicate: %s)', async duplicate => {
    const player = new Player({} as never, GUILD_ID);
    player.add(makeQueuedSong('History'));
    player.add(makeQueuedSong('Current'));
    player.add(makeQueuedSong('Existing upcoming'));
    player.manualForward(1);
    player.voiceConnection = {state: {status: 'ready'}} as never;
    player.status = STATUS.PLAYING;
    const resolvedSongs = [makeSong('New one'), makeSong('New two'), makeSong('New three')];
    const inputSongs = duplicate ? [...resolvedSongs, {...resolvedSongs[0], title: 'Duplicate title'}] : resolvedSongs;
    const getSongs = {getSongs: vi.fn().mockResolvedValue([inputSongs, ''])};
    const playerManager = {get: vi.fn(() => player)};
    const cache = {wrap: vi.fn()};
    const service = new AddQueryToQueue(
      getSongs as never,
      playerManager as never,
      {ENABLE_SPONSORBLOCK: false, SPONSORBLOCK_TIMEOUT: 5} as never,
      cache as never,
      {attachToReply: vi.fn().mockResolvedValue(undefined)} as never,
    );
    const interaction = makeQueueInteraction();
    dependencyMocks.arrayShuffle.mockImplementation((items: unknown[]) => [...items].reverse());

    await service.addToQueue({
      query: 'playlist',
      addToFrontOfQueue: false,
      shuffleAdditions: true,
      shouldSplitChapters: false,
      skipCurrentTrack: false,
      interaction: interaction as never,
    });

    const state = player as unknown as {queue: QueuedSong[]; queuePosition: number};
    expect(dependencyMocks.arrayShuffle).toHaveBeenCalledOnce();
    expect(dependencyMocks.arrayShuffle).toHaveBeenCalledWith(resolvedSongs);
    expect(state.queuePosition).toBe(1);
    expect(state.queue.map(song => song.title)).toEqual([
      'History',
      'Current',
      'Existing upcoming',
      'New three',
      'New two',
      'New one',
    ]);
    expect(player.getCurrent()?.title).toBe('Current');
    expect(player.getQueue().map(song => song.title)).toEqual([
      'Existing upcoming',
      'New three',
      'New two',
      'New one',
    ]);
  });
});

describe('PLAY-13 private cookie-copy preservation', () => {
  it('runs without a cookie argument when no cookie source is configured', async () => {
    delete process.env.YT_DLP_COOKIES_PATH;
    process.env.YT_DLP_PATH = '/fake/yt-dlp';

    await expect(getYouTubeMediaSource('abcdefghijk')).resolves.toEqual({
      url: 'https://media.example/audio.webm',
      headers: {'User-Agent': 'Muse test'},
      isLive: false,
    });

    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    const [executable, args] = dependencyMocks.execa.mock.calls[0] as [string, string[]];
    expect(executable).toBe('/fake/yt-dlp');
    expect(args).not.toContain('--cookies');
    expect(args.at(-1)).toBe('https://www.youtube.com/watch?v=abcdefghijk');
  });

  it('copies configured cookies with private modes during extraction and removes the copy after success', async () => {
    const fixtureDirectory = await fs.mkdtemp(path.join(tmpdir(), 'muse-playback-gaps-fixture-'));
    const sourcePath = path.join(fixtureDirectory, 'mounted-cookies.txt');
    await fs.writeFile(sourcePath, 'private-cookie-bytes', 'utf8');
    process.env.YT_DLP_COOKIES_PATH = sourcePath;
    process.env.YT_DLP_PATH = '/fake/yt-dlp';
    let temporaryCookiesPath = '';
    let temporaryDirectory = '';

    dependencyMocks.execa.mockImplementation(async (_executable: string, args: string[]) => {
      const cookiesIndex = args.indexOf('--cookies');
      temporaryCookiesPath = args[cookiesIndex + 1];
      temporaryDirectory = path.dirname(temporaryCookiesPath);
      const [directoryStats, fileStats, contents] = await Promise.all([
        fs.stat(temporaryDirectory),
        fs.stat(temporaryCookiesPath),
        fs.readFile(temporaryCookiesPath, 'utf8'),
      ]);
      expect(temporaryCookiesPath).not.toBe(sourcePath);
      // Windows implements chmod as a compatibility no-op and does not report
      // POSIX permission bits. Keep the security assertions on POSIX while
      // still exercising private-copy creation and cleanup on Windows.
      if (process.platform !== 'win32') {
        expect(directoryStats.mode & 0o777).toBe(0o700);
        expect(fileStats.mode & 0o777).toBe(0o600);
      }

      expect(contents).toBe('private-cookie-bytes');
      return {stdout: VALID_MEDIA_RESPONSE};
    });

    try {
      await getYouTubeMediaSource('https://www.youtube.com/watch?v=abcdefghijk');

      await expect(fs.access(temporaryDirectory)).rejects.toMatchObject({code: 'ENOENT'});
      await expect(fs.readFile(sourcePath, 'utf8')).resolves.toBe('private-cookie-bytes');
    } finally {
      await fs.rm(fixtureDirectory, {recursive: true, force: true});
    }
  });

  it('removes the private cookie copy when extraction fails', async () => {
    const fixtureDirectory = await fs.mkdtemp(path.join(tmpdir(), 'muse-playback-gaps-fixture-'));
    const sourcePath = path.join(fixtureDirectory, 'mounted-cookies.txt');
    await fs.writeFile(sourcePath, 'private-cookie-bytes', 'utf8');
    process.env.YT_DLP_COOKIES_PATH = sourcePath;
    let temporaryDirectory = '';

    dependencyMocks.execa.mockImplementation(async (_executable: string, args: string[]) => {
      const cookiesIndex = args.indexOf('--cookies');
      const temporaryCookiesPath = args[cookiesIndex + 1];
      temporaryDirectory = path.dirname(temporaryCookiesPath);
      await expect(fs.access(temporaryCookiesPath)).resolves.toBeUndefined();
      throw {stderr: 'extractor process failed'};
    });

    try {
      await expect(getYouTubeMediaSource('abcdefghijk'))
        .rejects.toThrow('yt-dlp failed to extract media: extractor process failed');
      await expect(fs.access(temporaryDirectory)).rejects.toMatchObject({code: 'ENOENT'});
    } finally {
      await fs.rm(fixtureDirectory, {recursive: true, force: true});
    }
  });

  it('does not fall back to anonymous extraction after a signed-in verification rejection', async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), 'muse-verification-'));
    const sourcePath = path.join(directory, 'cookies.txt');
    try {
      await fs.writeFile(sourcePath, 'fixture', {mode: 0o600});
      process.env.YT_DLP_COOKIES_PATH = sourcePath;
      dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'});

      await expect(getYouTubeMediaSource('abcdefghijk')).rejects.toThrow('YouTube requires verification');
      expect(dependencyMocks.execa).toHaveBeenCalledOnce();
      const args = dependencyMocks.execa.mock.calls[0][1] as string[];
      expect(args).toContain('--cookies');
      await expect(fs.access(args[args.indexOf('--cookies') + 1])).rejects.toMatchObject({code: 'ENOENT'});
      await expect(fs.readFile(sourcePath, 'utf8')).resolves.toBe('fixture');
    } finally {
      await fs.rm(directory, {recursive: true, force: true});
    }
  });
});

describe('PLAY-14 yt-dlp unavailable classification preservation', () => {
  it.each(['you\'re', 'you’re'])('reports a verification challenge (%s) without exposing extractor instructions', async wording => {
    const detail = `ERROR: [youtube] abcdefghijk: Sign in to confirm ${wording} not a bot. Use --cookies for authentication.\nRequested format is not available`;
    dependencyMocks.execa.mockRejectedValue({stderr: detail});

    const error = await getYouTubeMediaSource('abcdefghijk').catch((error: unknown) => error);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(YtDlpMediaUnavailableError);
    expect(error).toMatchObject({name: 'YouTubeVerificationError', message: expect.stringContaining('YouTube requires verification')});
    expect((error as Error).message).not.toMatch(/--cookies|abcdefghijk|format is not available/);
    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
  });

  it.each([
    ['This video is not available', 'unavailable'],
    ['Video unavailable', 'unavailable'],
    ['Private video', 'unavailable'],
    ['Video has been removed', 'unavailable'],
    ['This is members-only content', 'unavailable'],
    ['Sign in to confirm your age', 'age-restricted'],
  ])('classifies %s as %s', async (detail, reason) => {
    dependencyMocks.execa.mockRejectedValue({stderr: `ERROR: ${detail}`});

    await expect(getYouTubeMediaSource('abcdefghijk')).rejects.toMatchObject({
      name: 'YtDlpMediaUnavailableError',
      reason,
      message: `yt-dlp failed to extract media: ERROR: ${detail}`,
    });
  });

  it('surfaces a general extraction failure without misclassifying it as unavailable', async () => {
    dependencyMocks.execa.mockRejectedValue({stderr: 'ERROR: upstream TLS handshake failed'});

    try {
      await getYouTubeMediaSource('abcdefghijk');
      throw new Error('Expected extraction to fail');
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(YtDlpMediaUnavailableError);
      expect((error as Error).message).toBe('yt-dlp failed to extract media: ERROR: upstream TLS handshake failed');
    }
  });
});

describe('PLAY-14 unplayable queue continuation preservation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [new YtDlpMediaUnavailableError('video unavailable', 'unavailable'), 'unavailable media'],
    [new YtDlpMediaUnavailableError('private video', 'unavailable'), 'private media'],
    [new YtDlpMediaUnavailableError('video has been removed', 'unavailable'), 'removed media'],
    [new YtDlpMediaUnavailableError('sign in to confirm your age', 'age-restricted'), 'age-restricted media without a fallback'],
    [new FfmpegMediaUnavailableError(new Error('Server returned 403 Forbidden')), 'rejected FFmpeg media URL'],
    [{statusCode: 410}, 'HTTP 410 media'],
  ])('advances exactly once past %s (%s)', async playbackError => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const {getStream, player} = makeReadyPlayer();
    const unavailable = makeQueuedSong('Unavailable');
    const next = makeQueuedSong('Next playable');
    player.add(unavailable);
    player.add(next);
    getStream
      .mockRejectedValueOnce(playbackError)
      .mockResolvedValueOnce(Readable.from([]));
    const manualForward = vi.spyOn(player, 'manualForward');

    await player.play();

    expect(manualForward).toHaveBeenCalledOnce();
    expect(manualForward).toHaveBeenCalledWith(1);
    expect(player.getCurrent()).toBe(next);
    expect(player.getQueue()).toEqual([]);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(getStream).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledOnce();
  });

  it('finishes an unavailable final entry in IDLE and schedules only the configured idle timer', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dependencyMocks.getGuildSettings.mockResolvedValue({
      autoAnnounceNextSong: false,
      secondsToWaitAfterQueueEmpties: 7,
    });
    const {getStream, player, voiceConnection} = makeReadyPlayer();
    player.add(makeQueuedSong('Unavailable final entry'));
    getStream.mockRejectedValueOnce(new YtDlpMediaUnavailableError('private video'));
    const manualForward = vi.spyOn(player, 'manualForward');

    await player.play();

    expect(manualForward).toHaveBeenCalledOnce();
    expect(player.getCurrent()).toBeNull();
    expect(player.status).toBe(STATUS.IDLE);
    expect(player.getPosition()).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
    expect(voiceConnection.destroy).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledOnce();
  });

  it('surfaces general playback extraction errors without advancing the queue', async () => {
    const extractionError = new Error('ffmpeg input failed');
    const {getStream, player} = makeReadyPlayer();
    const current = makeQueuedSong('Current');
    player.add(current);
    player.add(makeQueuedSong('Must remain upcoming'));
    getStream.mockRejectedValueOnce(extractionError);
    const manualForward = vi.spyOn(player, 'manualForward');

    await expect(player.play()).rejects.toBe(extractionError);

    expect(manualForward).not.toHaveBeenCalled();
    expect(player.getCurrent()).toBe(current);
    expect(player.getQueue().map(song => song.title)).toEqual(['Must remain upcoming']);
    expect(player.status).toBe(STATUS.PAUSED);
  });

  it('consumes a verification failure during join once and lets the listener resume after access returns', async () => {
    const fallbackResolver = vi.fn();
    const fileCache = {getEntryFor: vi.fn().mockResolvedValue(null)};
    const player = new Player(fileCache as never, GUILD_ID, fallbackResolver);
    player.voiceConnection = makeVoiceConnection() as never;
    const createRemoteReadStream = vi.fn().mockResolvedValue(Readable.from([]));
    Object.assign(player, {createRemoteReadStream});
    const current = {...makeQueuedSong('Current'), url: 'abcdefghijk'};
    const upcoming = makeQueuedSong('Must remain upcoming');
    player.add(current);
    player.add(upcoming);
    const manualForward = vi.spyOn(player, 'manualForward');
    dependencyMocks.execa.mockRejectedValueOnce({
      stderr: 'ERROR: [youtube] abcdefghijk: Sign in to confirm you’re not a bot. Use --cookies for authentication.',
    });

    player.prepareAudio(current);
    await flushAsyncWork();
    await expect(player.play()).rejects.toThrow('YouTube requires verification');

    expect(player.getCurrent()).toBe(current);
    expect(player.getQueue()).toEqual([upcoming]);
    expect(player.status).toBe(STATUS.PAUSED);
    expect(manualForward).not.toHaveBeenCalled();
    expect(fallbackResolver).not.toHaveBeenCalled();
    expect(createRemoteReadStream).not.toHaveBeenCalled();
    expect(dependencyMocks.createAudioPlayer).not.toHaveBeenCalled();
    expect(dependencyMocks.execa).toHaveBeenCalledOnce();

    await player.play({resume: true});
    expect(player.getCurrent()).toBe(current);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(createRemoteReadStream).toHaveBeenCalledOnce();
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    player.stop();
  });
});

describe('CTRL-20 audio-idle advance preservation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps the challenged next entry at zero after natural completion and resumes it once', async () => {
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    const createRemoteReadStream = vi.fn().mockResolvedValue(Readable.from([]));
    Object.assign(player, {createRemoteReadStream});
    const next = {...makeQueuedSong('Second'), url: 'nextvideo01', length: 10};
    const later = makeQueuedSong('Later');
    player.add(makeQueuedSong('Finished'));
    player.add(next);
    player.add(later);
    await player.play();
    const render = vi.fn();
    player.setPlayingMessageUpdater(async () => {
      render(player.playbackNotice);
    });
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: [youtube] nextvideo01: Sign in to confirm you’re not a bot.'});
    await vi.advanceTimersByTimeAsync(100_000);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    render.mockClear();

    await expect(getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'}))
      .rejects.toThrow('YouTube requires verification');

    expect(player.getCurrent()).toBe(next);
    expect(player.getPosition()).toBe(0);
    expect(player.status).toBe(STATUS.PAUSED);
    expect(player.getQueue()).toEqual([later]);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenLastCalledWith(expect.stringContaining('YouTube requires verification'));

    await player.play({resume: true});
    expect(player.getCurrent()).toBe(next);
    expect(player.getPosition()).toBe(0);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(player.playbackNotice).toBeUndefined();
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(3);
    expect(dependencyMocks.execa.mock.calls[2][1].at(-1)).toContain(next.url);
    player.stop();
  });

  it('ignores Idle emitted when a manual transition programmatically stops the prior audio player', async () => {
    dependencyMocks.getGuildSettings.mockResolvedValue({
      autoAnnounceNextSong: true,
      secondsToWaitAfterQueueEmpties: 0,
    });
    const {createReadStream, player} = makeProductionStreamPlayer();
    player.add(makeQueuedSong('First'));
    player.add(makeQueuedSong('Second'));
    player.add(makeQueuedSong('Third'));
    const send = vi.fn().mockResolvedValue(undefined);
    Object.assign(player, {currentChannel: {send}});
    await player.play();
    const priorAudioPlayer = getPrivatePlayer(player).audioPlayer!;
    priorAudioPlayer.stop.mockReturnValue(true);
    const nextStreamStarted = makeDeferred<void>();
    const nextStream = makeDeferred<Readable>();
    createReadStream.mockImplementationOnce(() => {
      nextStreamStarted.resolve(undefined);
      return nextStream.promise;
    });

    const forward = player.forward(1);
    await nextStreamStarted.promise;
    priorAudioPlayer.emit('idle', {status: 'playing'}, {status: 'idle'});
    await flushAsyncWork();
    nextStream.resolve(Readable.from([]));
    await forward;

    expect(priorAudioPlayer.stop).toHaveBeenCalled();
    expect(player.getCurrent()?.title).toBe('Second');
    expect(player.getQueue().map(song => song.title)).toEqual(['Third']);
    expect(createReadStream).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it('ignores Idle synchronously emitted by a same-entry programmatic replacement', async () => {
    dependencyMocks.getGuildSettings.mockResolvedValue({
      autoAnnounceNextSong: true,
      secondsToWaitAfterQueueEmpties: 0,
    });
    const {createReadStream, player} = makeProductionStreamPlayer();
    const current = makeQueuedSong('Current');
    player.add(current);
    player.add(makeQueuedSong('Upcoming'));
    const send = vi.fn().mockResolvedValue(undefined);
    Object.assign(player, {currentChannel: {send}});
    await player.play();
    const priorAudioPlayer = getPrivatePlayer(player).audioPlayer!;
    let emittedIdle = false;
    priorAudioPlayer.stop.mockImplementation(() => {
      if (!emittedIdle) {
        emittedIdle = true;
        priorAudioPlayer.emit('idle', {status: 'playing'}, {status: 'idle'});
      }

      return true;
    });

    await player.play();
    await flushAsyncWork();

    expect(player.getCurrent()).toBe(current);
    expect(player.getQueue().map(song => song.title)).toEqual(['Upcoming']);
    expect(createReadStream).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves same-entry paused resume on the current audio player', async () => {
    const {createReadStream, player} = makeProductionStreamPlayer();
    const current = makeQueuedSong('Current');
    player.add(current);
    player.add(makeQueuedSong('Upcoming'));
    await player.play();
    const audioPlayer = getPrivatePlayer(player).audioPlayer!;

    player.pause();
    await player.play();

    expect(player.getCurrent()).toBe(current);
    expect(player.getQueue().map(song => song.title)).toEqual(['Upcoming']);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(getPrivatePlayer(player).audioPlayer).toBe(audioPlayer);
    expect(audioPlayer.unpause).toHaveBeenCalledOnce();
    expect(createReadStream).toHaveBeenCalledOnce();
  });

  it('announces only the natural idle advance, not a manual forward', async () => {
    dependencyMocks.getGuildSettings.mockResolvedValue({
      autoAnnounceNextSong: true,
      secondsToWaitAfterQueueEmpties: 0,
    });
    const {player} = makeReadyPlayer();
    player.add(makeQueuedSong('First'));
    player.add(makeQueuedSong('Second'));
    player.add(makeQueuedSong('Third'));
    const send = vi.fn().mockResolvedValue(undefined);
    Object.assign(player, {currentChannel: {send}});
    await player.play();

    await player.forward(1);
    expect(player.getCurrent()?.title).toBe('Second');
    expect(send).not.toHaveBeenCalled();

    getPrivatePlayer(player).audioPlayer!.emit('idle', {status: 'playing'}, {status: 'idle'});
    await flushAsyncWork();

    expect(player.getCurrent()?.title).toBe('Third');
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({embeds: [{title: 'playing'}]});
  });

  it.each(['pending', 'acknowledging', 'rejected'])('allows a retry only after a challenge was received before resume (prefetch %s)', async state => {
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([]))});
    const next = makeQueuedSong('Next');
    player.add(makeQueuedSong('Current'));
    player.add(next);
    await player.play();
    const pending = makeDeferred<void>();
    dependencyMocks.execa.mockImplementationOnce(async () => {
      await pending.promise;
      throw {stderr: 'ERROR: Sign in to confirm you’re not a bot.'};
    });
    if (state === 'rejected') {
      pending.resolve();
    }

    await vi.advanceTimersByTimeAsync(60_000);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    player.pause();
    await player.forward(1);
    if (state === 'acknowledging') {
      const interaction = makeQueueInteraction();
      const command = new Resume({get: () => player} as never, {ensureMessage: vi.fn()} as never);
      interaction.deferReply.mockImplementationOnce(async () => {
        pending.resolve();
        await flushAsyncWork();
      });
      await expect(command.execute(interaction as never)).rejects.toBeInstanceOf(YouTubeVerificationError);
      expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    }

    if (state === 'pending') {
      const resuming = player.play({resume: true});
      await flushAsyncWork();
      pending.resolve();
      await expect(resuming).rejects.toBeInstanceOf(YouTubeVerificationError);
      expect(player.status).toBe(STATUS.PAUSED);
      expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    }

    await player.play({resume: true});
    expect(player.getCurrent()).toBe(next);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(3);
    player.stop();
  });

  it('does not interrupt a recovered stream when another resume finishes acknowledging late', async () => {
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    const createRemoteReadStream = vi.fn().mockResolvedValue(Readable.from([]));
    Object.assign(player, {createRemoteReadStream});
    player.add(makeQueuedSong('First'));
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'});
    await expect(player.play()).rejects.toBeInstanceOf(YouTubeVerificationError);
    const interaction = makeQueueInteraction();
    const command = new Resume({get: () => player} as never, {ensureMessage: vi.fn()} as never);
    interaction.deferReply.mockImplementationOnce(async () => {
      await player.play({resume: true});
      await vi.advanceTimersByTimeAsync(1000);
    });
    await command.execute(interaction as never);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    expect(createRemoteReadStream).toHaveBeenCalledOnce();
    expect(player.getPosition()).toBe(1);
    player.stop();
  });

  it.each([true, false])('shares a pending retry between concurrent resume controls (success %s)', async success => {
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    const createRemoteReadStream = vi.fn().mockResolvedValue(Readable.from([]));
    Object.assign(player, {createRemoteReadStream});
    player.add(makeQueuedSong('First'));
    const challenge = {stderr: 'ERROR: Sign in to confirm you’re not a bot.'};
    const pending = makeDeferred<void>();
    dependencyMocks.execa.mockRejectedValueOnce(challenge).mockImplementationOnce(async () => {
      await pending.promise;
      if (!success) {
        throw challenge;
      }

      return {stdout: VALID_MEDIA_RESPONSE};
    });
    await expect(player.play()).rejects.toBeInstanceOf(YouTubeVerificationError);
    const first = player.play({resume: true});
    await flushAsyncWork();
    const second = player.play({resume: true});
    await flushAsyncWork();
    pending.resolve();
    const results = await Promise.allSettled([first, second]);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    expect(results.every(result => result.status === (success ? 'fulfilled' : 'rejected'))).toBe(true);
    if (!success) {
      expect(player.status).toBe(STATUS.PAUSED);
      await player.play({resume: true});
      expect(dependencyMocks.execa).toHaveBeenCalledTimes(3);
    }

    expect(createRemoteReadStream).toHaveBeenCalledOnce();
    expect(player.status).toBe(STATUS.PLAYING);
    player.stop();
  });

  it('does not treat a skipped unavailable entry as an explicit resume of a challenged prefetch', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {
      createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([])),
      createReadStream: vi.fn().mockRejectedValue(new FfmpegMediaUnavailableError(new Error('Server returned 404 Not Found'))),
    });
    const next = makeQueuedSong('Next');
    player.add(makeQueuedSong('First'));
    player.add(next);
    await player.play();
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'});
    await vi.advanceTimersByTimeAsync(60_000);
    player.add({...makeQueuedSong('Missing'), source: MediaSource.HLS}, {immediate: true});
    await expect(getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'}))
      .rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getCurrent()).toBe(next);
    expect(player.status).toBe(STATUS.PAUSED);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    player.stop();
  });

  it('does not retry a rejected prefetch when a listener navigates back before resuming', async () => {
    const {player} = makeProductionStreamPlayer();
    const first = makeQueuedSong('First');
    const next = makeQueuedSong('Next');
    player.add(first);
    player.add(next);
    await player.play();
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'});
    await vi.advanceTimersByTimeAsync(60_000);
    player.pause();
    await player.forward(1);
    await player.back();
    await player.play({resume: true});
    expect(player.getCurrent()).toBe(first);
    Object.assign(player, {fileCache: {getEntryFor: vi.fn().mockResolvedValue(null)}});
    await expect(getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'}))
      .rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getCurrent()).toBe(next);
    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    player.stop();
  });

  it('retains a challenged prefetch when navigation retires the waiting playback attempt', async () => {
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([]))});
    const first = makeQueuedSong('First');
    player.add(first);
    player.add(makeQueuedSong('Next'));
    await player.play();
    const pending = makeDeferred<void>();
    dependencyMocks.execa.mockImplementationOnce(async () => {
      await pending.promise;
      throw {stderr: 'ERROR: Sign in to confirm you’re not a bot.'};
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const idle = getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'});
    await flushAsyncWork();
    await player.back();
    pending.resolve();
    await idle;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(player.getCurrent()).toBe(first);
    await expect(getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'}))
      .rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(3);
    player.stop();
  });

  it('keeps a verification rejection when the cached next track cannot be decoded', async () => {
    const fileCache = {getEntryFor: vi.fn().mockResolvedValue(null), invalidate: vi.fn()};
    const player = new Player(fileCache as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {
      createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([])),
      createReadStream: vi.fn().mockRejectedValue(new FfmpegMediaUnavailableError(new Error('corrupt'), 'invalid-output')),
    });
    player.add(makeQueuedSong('First'));
    player.add(makeQueuedSong('Next'));
    await player.play();
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'});
    await vi.advanceTimersByTimeAsync(60_000);
    fileCache.getEntryFor.mockResolvedValueOnce({path: '/cached/example', generation: 'corrupt'});
    await expect(getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'}))
      .rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(fileCache.invalidate).toHaveBeenCalledOnce();
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    player.stop();
  });

  it.each(['unpause', 'seek'])('keeps the next chapter’s rejected preparation after a cached %s', async action => {
    const {player} = makeProductionStreamPlayer();
    const first = makeQueuedSong('First');
    player.add(first);
    player.add({...first, offset: first.length, title: 'Next'});
    await player.play();
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'});
    await vi.advanceTimersByTimeAsync(60_000);
    if (action === 'seek') {
      await player.seek(62);
    } else {
      player.pause();
      await player.play({resume: true});
    }

    await vi.advanceTimersByTimeAsync(1000);
    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    player.stop();
  });

  it.each([false, true])('remembers a rejected transition after going back to cached audio (retry in flight %s)', async retry => {
    const {player} = makeProductionStreamPlayer();
    const cached = {path: '/cached/first.webm', generation: 'cached'};
    const getEntryFor = vi.fn().mockResolvedValue(null).mockResolvedValueOnce(cached);
    Object.assign(player, {fileCache: {getEntryFor}, createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([]))});
    player.add(makeQueuedSong('First'));
    player.add(makeQueuedSong('Next'));
    await player.play();
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'});
    await vi.advanceTimersByTimeAsync(60_000);
    const idle = () => getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'});
    await expect(idle()).rejects.toBeInstanceOf(YouTubeVerificationError);
    const pending = makeDeferred<void>();
    let resuming: Promise<void> | undefined;
    if (retry) {
      dependencyMocks.execa.mockImplementationOnce(async () => {
        await pending.promise;
        throw {stderr: 'ERROR: Sign in to confirm you’re not a bot.'};
      });
      resuming = player.play({resume: true});
      await flushAsyncWork();
      expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    }

    getEntryFor.mockResolvedValueOnce(cached);
    await player.back();
    if (resuming) {
      pending.resolve();
      await expect(resuming).rejects.toBeInstanceOf(YouTubeVerificationError);
    }

    await player.play({resume: true});
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(idle()).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(retry ? 2 : 1);
    await player.play({resume: true});
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(retry ? 3 : 2);
    player.stop();
  });

  it('retries a rejected preparation belonging to the restored queue entry on explicit resume', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const original = makeQueuedSong('Original');
    const alternate = makeSong('Alternate');
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID, async () => alternate);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([]))});
    player.add(original);
    const restricted = {stderr: 'ERROR: Sign in to confirm your age'};
    dependencyMocks.execa.mockRejectedValueOnce(restricted)
      .mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'})
      .mockRejectedValueOnce(restricted);
    await expect(player.play()).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getCurrent()).toBe(original);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    await player.play({resume: true});
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(4);
    expect(player.getCurrent()?.url).toBe(alternate.url);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(player.playbackNotice).toBeUndefined();
    player.stop();
  });

  it('skips unavailable chapters when a retry replaces a verification error with an unavailable response', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([]))});
    const first = makeQueuedSong('First');
    const later = makeQueuedSong('Later');
    player.add(first);
    player.add({...first, offset: first.length, title: 'Next'});
    player.add(later);
    const unavailable = {stderr: 'ERROR: Video unavailable'};
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: Sign in to confirm you’re not a bot.'})
      .mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    await expect(player.play()).rejects.toBeInstanceOf(YouTubeVerificationError);
    await player.play({resume: true});
    expect(player.getCurrent()).toBe(later);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(player.playbackNotice).toBeUndefined();
    player.stop();
  });

  it('expires a challenge relative to the latest rejected extraction, not the initial prefetch', async () => {
    const {player} = makeProductionStreamPlayer();
    const getEntryFor = vi.fn().mockResolvedValue(null);
    player.add(makeQueuedSong('First'));
    player.add(makeQueuedSong('Next'));
    await player.play();
    Object.assign(player, {fileCache: {getEntryFor}});
    const challenge = {stderr: 'ERROR: Sign in to confirm you’re not a bot.'};
    dependencyMocks.execa.mockRejectedValueOnce(challenge).mockRejectedValueOnce(challenge);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'}))
      .rejects.toBeInstanceOf(YouTubeVerificationError);
    await vi.advanceTimersByTimeAsync(570_000);
    await expect(player.play({resume: true})).rejects.toBeInstanceOf(YouTubeVerificationError);
    getEntryFor.mockResolvedValueOnce({path: '/cached/first.webm', generation: 'cached'});
    await player.back();
    await player.play({resume: true});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    player.stop();
  });

  it('prepares an upcoming chapter even when the first one was already cached during join', async () => {
    const {player} = makeProductionStreamPlayer();
    const first = makeQueuedSong('First');
    player.prepareAudio(first);
    await flushAsyncWork();
    player.add(first);
    player.add({...first, offset: first.length, title: 'Next'});
    await player.play();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    player.stop();
  });

  it.each([{isLive: true}, {length: 0}, {source: MediaSource.HLS}])('does not prepare the next song during an indefinite stream %o', async overrides => {
    const {player} = makeReadyPlayer();
    player.add({...makeQueuedSong('First'), ...overrides});
    player.add(makeQueuedSong('Next'));
    await player.play();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dependencyMocks.execa).not.toHaveBeenCalled();
    player.stop();
  });

  it('retains a verification rejection received after an unrelated successful resume', async () => {
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([]))});
    player.add(makeQueuedSong('First'));
    player.add(makeQueuedSong('Next'));
    await player.play();
    const pending = makeDeferred<void>();
    const challenge = {stderr: 'ERROR: Sign in to confirm you’re not a bot.'};
    dependencyMocks.execa.mockImplementationOnce(async () => {
      await pending.promise;
      throw challenge;
    }).mockRejectedValueOnce(challenge);
    await vi.advanceTimersByTimeAsync(60_000);
    player.add(makeQueuedSong('Inserted'), {immediate: true});
    const idle = () => getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'});
    await expect(idle()).rejects.toBeInstanceOf(YouTubeVerificationError);
    await player.play({resume: true});
    pending.resolve();
    await expect(idle()).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(4);
    player.stop();
  });

  it('discards older verification results once an explicit YouTube retry succeeds', async () => {
    const player = new Player({getEntryFor: vi.fn().mockResolvedValue(null)} as never, GUILD_ID);
    player.voiceConnection = makeVoiceConnection() as never;
    Object.assign(player, {createRemoteReadStream: vi.fn().mockResolvedValue(Readable.from([]))});
    const next = makeQueuedSong('Next');
    const inserted = makeQueuedSong('Inserted');
    player.add(makeQueuedSong('First'));
    player.add(next);
    await player.play();
    const challenge = {stderr: 'ERROR: Sign in to confirm you’re not a bot.'};
    dependencyMocks.execa.mockRejectedValueOnce(challenge).mockRejectedValueOnce(challenge);
    await vi.advanceTimersByTimeAsync(60_000);
    player.add(inserted, {immediate: true});
    await vi.advanceTimersByTimeAsync(1000);
    const idle = () => getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'});
    await expect(idle()).rejects.toBeInstanceOf(YouTubeVerificationError);
    await player.play({resume: true});
    expect(player.getCurrent()).toBe(inserted);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(5);
    await idle();
    expect(player.getCurrent()).toBe(next);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(dependencyMocks.execa).toHaveBeenCalledTimes(5);
    player.stop();
  });

  it('updates the card when a resume skips unavailable media and the next entry fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const {getStream, player} = makeReadyPlayer();
    const next = makeQueuedSong('Next');
    player.add(makeQueuedSong('Original'));
    player.add(next);
    const render = vi.fn();
    player.setPlayingMessageUpdater(async () => {
      render(player.getCurrent(), player.playbackNotice);
    });
    getStream.mockRejectedValueOnce(new YouTubeVerificationError())
      .mockRejectedValueOnce(new YtDlpMediaUnavailableError('private video'))
      .mockRejectedValueOnce(new Error('temporary failure'));
    await expect(player.play()).rejects.toBeInstanceOf(YouTubeVerificationError);
    await expect(player.play()).rejects.toThrow('temporary failure');
    expect(render).toHaveBeenLastCalledWith(next, undefined);
  });

  it('retries a challenged loop at zero but keeps the previous position after a failed manual seek', async () => {
    const {getStream, player} = makeReadyPlayer();
    const song = makeQueuedSong('Loop');
    player.add(song);
    await player.play();
    player.loopCurrentSong = true;
    await vi.advanceTimersByTimeAsync(20_000);
    getStream.mockRejectedValueOnce(new YouTubeVerificationError());
    await expect(player.seek(0)).rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getPosition()).toBe(20);
    await player.play();
    await vi.advanceTimersByTimeAsync(80_000);
    getStream.mockRejectedValueOnce(new YouTubeVerificationError());
    await expect(getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'}))
      .rejects.toBeInstanceOf(YouTubeVerificationError);
    expect(player.getPosition()).toBe(0);
    await player.play();
    expect(getStream).toHaveBeenLastCalledWith(song, {seek: 0, to: 100}, expect.anything());
    player.stop();
  });

  it('restarts the same entry from zero when song loop is enabled', async () => {
    const {getStream, player} = makeReadyPlayer();
    const repeated = makeQueuedSong('Repeated');
    player.add(repeated);
    await player.play();
    const entryId = player.getCurrentQueueEntryId();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(player.getPosition()).toBe(4);
    player.loopCurrentSong = true;

    await getPrivatePlayer(player).onAudioPlayerIdle(
      {status: 'playing'},
      {status: 'idle'},
    );

    expect(player.getCurrent()).toBe(repeated);
    expect(player.getCurrentQueueEntryId()).toBe(entryId);
    expect(player.getPosition()).toBe(0);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(getStream).toHaveBeenCalledTimes(2);
    expect(getStream).toHaveBeenLastCalledWith(repeated, {seek: 0, to: 100}, expect.objectContaining({song: repeated}));
  });

  it('re-adds each naturally completed entry so queue loop cycles in order', async () => {
    const {getStream, player} = makeReadyPlayer();
    const first = makeQueuedSong('First');
    const second = makeQueuedSong('Second');
    player.add(first);
    player.add(second);
    player.loopCurrentQueue = true;
    await player.play();
    const originalFirstEntryId = player.getCurrentQueueEntryId();

    await getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'});
    const secondEntryId = player.getCurrentQueueEntryId();
    expect(player.getCurrent()).toBe(second);
    expect(player.getQueue()).toEqual([first]);

    await getPrivatePlayer(player).onAudioPlayerIdle({status: 'playing'}, {status: 'idle'});

    expect(player.getCurrent()).toBe(first);
    expect(player.getQueue()).toEqual([second]);
    expect(player.getCurrentQueueEntryId()).not.toBe(originalFirstEntryId);
    expect(player.getCurrentQueueEntryId()).not.toBe(secondEntryId);
    expect(player.status).toBe(STATUS.PLAYING);
    expect(getStream).toHaveBeenCalledTimes(3);
  });

  it('contains and logs a rejected idle handler instead of leaking an unhandled rejection', async () => {
    const {player} = makeReadyPlayer();
    player.add(makeQueuedSong('First'));
    player.add(makeQueuedSong('Second'));
    await player.play();
    const idleError = new Error('natural advance failed');
    vi.spyOn(player, 'forward').mockRejectedValue(idleError);
    let resolveLogged!: (args: unknown[]) => void;
    const logged = new Promise<unknown[]>(resolve => {
      resolveLogged = resolve;
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      resolveLogged(args);
    });
    const audioPlayer = getPrivatePlayer(player).audioPlayer!;

    audioPlayer.emit('idle', {status: 'playing'}, {status: 'idle'});

    await expect(logged).resolves.toEqual([
      `Audio player idle handler failed for guild ${GUILD_ID}:`,
      idleError,
    ]);
    expect(consoleError).toHaveBeenCalledOnce();
  });
});

describe('initial audio preparation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const makePreparingPlayer = () => {
    const fileCache = {getEntryFor: vi.fn().mockResolvedValue(null)};
    const player = new Player(fileCache as never, GUILD_ID);
    const createRemoteReadStream = vi.fn().mockResolvedValue(Readable.from([]));
    const createReadStream = vi.fn().mockResolvedValue(Readable.from([]));
    Object.assign(player, {createRemoteReadStream, createReadStream});
    return {player, fileCache, createRemoteReadStream, createReadStream};
  };

  it('overlaps extraction with the voice handshake and consumes the result only after voice is ready', async () => {
    const {player, createRemoteReadStream} = makePreparingPlayer();
    const handshake = makeDeferred<void>();
    const extraction = makeDeferred<{stdout: string}>();
    const voiceConnection = makeVoiceConnection();
    dependencyMocks.joinVoiceChannel.mockReturnValue(voiceConnection);
    dependencyMocks.entersState.mockReturnValueOnce(handshake.promise);
    dependencyMocks.execa.mockReturnValueOnce(extraction.promise);
    const song = makeQueuedSong('First');

    const connecting = player.connect({id: 'voice-id', guild: {id: GUILD_ID}} as never);
    player.prepareAudio(song);
    await flushAsyncWork();

    expect(dependencyMocks.entersState).toHaveBeenCalledOnce();
    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    expect(player.getCurrent()).toBeNull();
    expect(dependencyMocks.createAudioPlayer).not.toHaveBeenCalled();

    player.add(song);
    const playing = player.play();
    extraction.resolve({stdout: VALID_MEDIA_RESPONSE});
    await flushAsyncWork();
    expect(createRemoteReadStream).not.toHaveBeenCalled();
    expect(voiceConnection.subscribe).not.toHaveBeenCalled();

    handshake.resolve();
    await Promise.all([connecting, playing]);

    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    expect(createRemoteReadStream).toHaveBeenCalledOnce();
    expect(voiceConnection.subscribe).toHaveBeenCalledOnce();
    expect(player.status).toBe(STATUS.PLAYING);
    player.stop();
  });

  it('uses the same chapter-bounded cache key as playback without remote extraction on a cache hit', async () => {
    const {player, fileCache, createReadStream, createRemoteReadStream} = makePreparingPlayer();
    fileCache.getEntryFor.mockResolvedValue({generation: 'cached', path: '/cached/chapter.webm'});
    player.voiceConnection = makeVoiceConnection() as never;
    const song = {...makeQueuedSong('Chapter'), offset: 30, length: 60};

    player.prepareAudio(song);
    await flushAsyncWork();
    player.add(song);
    await player.play();

    expect(dependencyMocks.execa).not.toHaveBeenCalled();
    expect(createRemoteReadStream).not.toHaveBeenCalled();
    expect(fileCache.getEntryFor).toHaveBeenCalledTimes(2);
    expect(fileCache.getEntryFor.mock.calls[0]).toEqual(fileCache.getEntryFor.mock.calls[1]);
    expect(createReadStream).toHaveBeenCalledWith(expect.objectContaining({
      url: '/cached/chapter.webm',
      cacheKey: JSON.stringify(['audio-v2', song.source, song.url, 90]),
      ffmpegInputOptions: ['-ss', '30'],
      ffmpegOutputOptions: ['-t', '60'],
    }));
    player.stop();
  });

  it('does not start extraction if Stop invalidates a pending cache lookup', async () => {
    const {player, fileCache} = makePreparingPlayer();
    const cacheLookup = makeDeferred<null>();
    fileCache.getEntryFor.mockReturnValueOnce(cacheLookup.promise);

    player.prepareAudio(makeQueuedSong('First'));
    player.stop();
    cacheLookup.resolve(null);
    await flushAsyncWork();

    expect(dependencyMocks.execa).not.toHaveBeenCalled();
    expect(dependencyMocks.createAudioPlayer).not.toHaveBeenCalled();
  });

  it('does not start playback when Stop retires preparation already being consumed', async () => {
    const {player, createRemoteReadStream} = makePreparingPlayer();
    player.voiceConnection = makeVoiceConnection() as never;
    const extraction = makeDeferred<{stdout: string}>();
    dependencyMocks.execa.mockReturnValueOnce(extraction.promise);
    const song = makeQueuedSong('First');

    player.prepareAudio(song);
    await flushAsyncWork();
    player.add(song);
    const playing = player.play();
    await flushAsyncWork();
    player.stop();
    extraction.resolve({stdout: VALID_MEDIA_RESPONSE});
    await playing;

    expect(player.getCurrent()).toBeNull();
    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    expect(createRemoteReadStream).not.toHaveBeenCalled();
    expect(dependencyMocks.createAudioPlayer).not.toHaveBeenCalled();
  });

  it('retries a speculative extraction failure through normal playback', async () => {
    const {player, createRemoteReadStream} = makePreparingPlayer();
    player.voiceConnection = makeVoiceConnection() as never;
    dependencyMocks.execa.mockRejectedValueOnce({stderr: 'ERROR: transient extractor failure'});
    const song = makeQueuedSong('First');

    player.prepareAudio(song);
    await flushAsyncWork();
    player.add(song);
    await player.play();

    expect(dependencyMocks.execa).toHaveBeenCalledTimes(2);
    expect(createRemoteReadStream).toHaveBeenCalledOnce();
    expect(player.status).toBe(STATUS.PLAYING);
    player.stop();
  });

  it('keeps an existing preparation when another request arrives during the handshake', async () => {
    const {player} = makePreparingPlayer();
    player.voiceConnection = makeVoiceConnection() as never;
    const song = makeQueuedSong('First');

    player.prepareAudio(song);
    player.prepareAudio(makeQueuedSong('Second'));
    await flushAsyncWork();
    player.add(song);
    await player.play();

    expect(dependencyMocks.execa).toHaveBeenCalledOnce();
    expect(dependencyMocks.execa.mock.calls[0][1].at(-1)).toBe(song.url);
    player.stop();
  });

  it('leaves HLS and livestream resolution to normal playback', () => {
    const {player, fileCache} = makePreparingPlayer();

    player.prepareAudio({...makeQueuedSong('HLS'), source: MediaSource.HLS});
    player.prepareAudio({...makeQueuedSong('Live'), isLive: true});

    expect(fileCache.getEntryFor).not.toHaveBeenCalled();
    expect(dependencyMocks.execa).not.toHaveBeenCalled();
  });
});
