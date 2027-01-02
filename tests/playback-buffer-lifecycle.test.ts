import {PassThrough, pipeline, type Readable} from 'node:stream';
import type {WriteStream} from 'fs-capacitor';
import type {AudioResource} from '@discordjs/voice';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const mocks = vi.hoisted(() => ({ffmpeg: vi.fn()}));
vi.mock('fluent-ffmpeg', () => ({default: mocks.ffmpeg}));
vi.mock('prism-media', async () => {
  const {PassThrough} = await import('node:stream');
  return {default: {opus: {WebmDemuxer: PassThrough}}};
});
vi.mock('@discordjs/voice', async importOriginal => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>();
  return {
    ...actual,
    createAudioResource: (input: Readable) => ({
      // Like Discord's demux/volume pipeline, destroying the downstream stream
      // propagates ERR_STREAM_PREMATURE_CLOSE to its source.
      playStream: pipeline(input, new PassThrough(), () => undefined),
      volume: {setVolume: vi.fn()},
    }),
  };
});
vi.mock('../src/services/file-cache.js', () => ({default: class {}}));
vi.mock('../src/utils/get-guild-settings.js', () => ({getGuildSettings: vi.fn()}));
vi.mock('../src/utils/build-embed.js', () => ({buildPlayingMessageEmbed: vi.fn()}));

import Player from '../src/services/player.js';

const makeFfmpeg = () => {
  let destination: WriteStream;
  let processFinished = false;
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const command = {
    inputOptions: () => command,
    outputOptions: () => command,
    noVideo: () => command,
    audioCodec: () => command,
    outputFormat: () => command,
    on: (event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, handler);
      return command;
    },
    pipe: (output: WriteStream) => {
      destination = output;
      // fluent-ffmpeg gives the process 20 ms to exit after output closure,
      // then reports cancellation even if stdout already reached EOF.
      output.on('close', () => {
        setTimeout(() => {
          if (!processFinished) {
            processFinished = true;
            command.outputCloseCancellation();
            handlers.get('error')?.(new Error('Output stream closed'));
          }
        }, 20);
      });
      output.write(Buffer.from([1]));
      return output;
    },
    kill: vi.fn(() => {
      if (!processFinished) {
        processFinished = true;
        handlers.get('error')?.(new Error('FFmpeg was killed'));
      }
    }),
    outputCloseCancellation: vi.fn(),
    finishOutput: () => destination.end(),
    completeProcess: () => {
      if (!processFinished) {
        processFinished = true;
        handlers.get('end')?.();
      }
    },
    complete: () => {
      command.finishOutput();
      command.completeProcess();
    },
    getBuffer: () => destination,
  };
  return command;
};

const startPlayback = async (cache: boolean) => {
  const command = makeFfmpeg();
  mocks.ffmpeg.mockReturnValue(command);
  const cacheDestination = new PassThrough();
  cacheDestination.resume();
  const player = new Player({createWriteStream: () => cacheDestination} as never, 'guild-id');
  const internals = player as unknown as {
    createReadStream(options: {url: string; cacheKey: string; cache: boolean}): Promise<Readable>;
    createAudioStream(input: Readable): AudioResource;
    playAudioPlayerResource(resource: AudioResource): void;
  };
  const input = await internals.createReadStream({url: 'https://media.example/signed', cacheKey: 'song', cache});
  const resource = internals.createAudioStream(input);
  Object.assign(player, {
    audioPlayer: {stop: () => resource.playStream.destroy(), play: vi.fn()},
    voiceConnection: {state: {status: 'ready'}, destroy: vi.fn()},
  });
  internals.playAudioPlayerResource(resource);
  return {cacheDestination, command, input, player, resource};
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('playback buffer cleanup', () => {
  it('keeps a background cache write alive when Stop cancels the playback pipeline', async () => {
    const {cacheDestination, command, input, player} = await startPlayback(true);
    player.stop();

    await vi.waitFor(() => expect(input.closed).toBe(true));
    expect(console.error).not.toHaveBeenCalled();
    expect(cacheDestination.destroyed).toBe(false);
    expect(command.kill).not.toHaveBeenCalled();
    expect(command.getBuffer().destroyed).toBe(false);

    command.complete();
    await vi.waitFor(() => expect(cacheDestination.writableFinished).toBe(true));
    await vi.waitFor(() => expect(command.getBuffer().closed).toBe(true));
  });

  it('keeps the stopped track buffer until FFmpeg exits after stdout EOF', async () => {
    const {cacheDestination, command, input, player} = await startPlayback(true);
    player.stop();
    await vi.waitFor(() => expect(input.closed).toBe(true));
    command.finishOutput();
    await vi.waitFor(() => expect(command.getBuffer().writableFinished).toBe(true));
    // Give fluent-ffmpeg's output-close cancellation a chance to run before
    // completing the process. An early release would discard this cache.
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(command.outputCloseCancellation).not.toHaveBeenCalled();
    expect(command.getBuffer().destroyed).toBe(false);
    expect(cacheDestination.destroyed).toBe(false);
    expect(cacheDestination.writableFinished).toBe(false);

    command.completeProcess();
    await vi.waitFor(() => expect(cacheDestination.writableFinished).toBe(true));
    await vi.waitFor(() => expect(command.getBuffer().closed).toBe(true));
    expect(console.error).not.toHaveBeenCalled();
  });

  it('waits for a delayed FFmpeg exit after uncached playback reaches EOF', async () => {
    const {command, resource} = await startPlayback(false);
    resource.playStream.resume();
    command.finishOutput();
    await vi.waitFor(() => expect(resource.playStream.closed).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 40));

    expect(command.kill).not.toHaveBeenCalled();
    expect(command.outputCloseCancellation).not.toHaveBeenCalled();
    expect(command.getBuffer().destroyed).toBe(false);
    command.completeProcess();
    await vi.waitFor(() => expect(command.getBuffer().closed).toBe(true));
  });

  it('kills uncached FFmpeg and releases its temporary buffer after Stop', async () => {
    const {command, input, player} = await startPlayback(false);
    player.stop();

    await vi.waitFor(() => expect(input.closed).toBe(true));
    await vi.waitFor(() => expect(command.getBuffer().closed).toBe(true));
    expect(command.kill).toHaveBeenCalledWith('SIGKILL');
    expect(console.error).not.toHaveBeenCalled();
  });

  it('still reports an unexpected playback pipeline closure and discards its cache', async () => {
    const {cacheDestination, command, input, resource} = await startPlayback(true);
    resource.playStream.destroy();

    await vi.waitFor(() => expect(input.closed).toBe(true));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Premature close'));
    expect(cacheDestination.destroyed).toBe(true);
    await vi.waitFor(() => expect(command.getBuffer().closed).toBe(true));
  });

  it('releases the temporary buffer when playback and cache finish normally', async () => {
    const {cacheDestination, command, resource} = await startPlayback(true);
    resource.playStream.resume();
    command.complete();

    await vi.waitFor(() => expect(resource.playStream.closed).toBe(true));
    await vi.waitFor(() => expect(command.getBuffer().closed).toBe(true));
    expect(cacheDestination.writableFinished).toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });
});
