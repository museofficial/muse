import 'reflect-metadata';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {SlashCommandStringOption} from '@discordjs/builders';

const mocks = vi.hoisted(() => ({youtube: vi.fn()}));
vi.mock('../src/utils/get-youtube-suggestions-for.js', () => ({default: mocks.youtube}));

import Play from '../src/commands/play.js';
import {SpotifySuggestionsUnavailableError} from '../src/utils/get-youtube-and-spotify-suggestions-for.js';

const makeInteraction = () => ({options: {getString: () => 'search'}, respond: vi.fn()});
const liveCache = {wrap: (fetch: (...args: unknown[]) => unknown, ...args: unknown[]) => fetch(...args)};
const expectValidChoices = (choices: Array<{name: string; value: string}>) => {
  expect(choices.length).toBeLessThanOrEqual(25);
  expect(() => new SlashCommandStringOption().setName('query').setDescription('query').addChoices(...choices).toJSON()).not.toThrow();
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.youtube.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('/play autocomplete output limits', () => {
  it('responds before the interaction expires even when cache lookup stalls', async () => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let resolveLookup!: (value: Array<{name: string; value: string}>) => void;
    const cache = {wrap: vi.fn(() => new Promise(resolve => {
      resolveLookup = resolve;
    }))};
    const interaction = makeInteraction();
    const pending = new Play(undefined as never, cache as never, {} as never).handleAutocompleteInteraction(interaction as never);

    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    expect(interaction.respond).toHaveBeenCalledExactlyOnceWith([]);
    expect(warning).toHaveBeenCalledWith('Play autocomplete lookup timed out.');

    resolveLookup([{name: 'Late result', value: 'late'}]);
    await vi.runAllTimersAsync();
    expect(interaction.respond).toHaveBeenCalledOnce();
  });

  it('handles a provider rejection after the response deadline without responding twice', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let rejectLookup!: (error: Error) => void;
    const cache = {wrap: vi.fn(() => new Promise((resolve, reject) => {
      rejectLookup = reject;
    }))};
    const interaction = makeInteraction();
    const pending = new Play(undefined as never, cache as never, {} as never).handleAutocompleteInteraction(interaction as never);

    await vi.advanceTimersByTimeAsync(2_000);
    await pending;
    rejectLookup(new Error('late provider failure'));
    await vi.runAllTimersAsync();

    expect(interaction.respond).toHaveBeenCalledExactlyOnceWith([]);
  });

  it('clears the response timer after a fast cache hit', async () => {
    vi.useFakeTimers();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cache = {wrap: vi.fn().mockResolvedValue([{name: 'Song', value: 'song'}])};
    const interaction = makeInteraction();

    await new Play(undefined as never, cache as never, {} as never).handleAutocompleteInteraction(interaction as never);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(interaction.respond).toHaveBeenCalledExactlyOnceWith([{name: 'Song', value: 'song'}]);
    expect(warning).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds provider labels without changing valid query values or Spotify URIs', async () => {
    const query = 'q'.repeat(100);
    mocks.youtube.mockResolvedValue([query, 'ordinary query']);
    const spotify = {search: vi.fn().mockResolvedValue({body: {
      albums: {items: [{id: 'album-id', name: 'a'.repeat(100), artists: [{name: 'Artist'}]}]},
      tracks: {items: [{id: 'track-id', name: 't'.repeat(100), artists: [{name: 'Artist'}]}]},
    }})};
    const interaction = makeInteraction();

    await new Play({spotify} as never, liveCache as never, {} as never).handleAutocompleteInteraction(interaction as never);

    const choices = interaction.respond.mock.calls[0][0];
    expectValidChoices(choices);
    expect(choices.map((choice: {value: string}) => choice.value)).toEqual([
      query, 'ordinary query', 'spotify:album:album-id', 'spotify:track:track-id',
    ]);
    expect(choices[1]).toEqual({name: 'YouTube: ordinary query', value: 'ordinary query'});
  });

  it.each(['cache', 'spotify fallback'])('normalizes %s results at the response boundary', async source => {
    const suggestions = [
      {name: 'Too long', value: 'q'.repeat(101)},
      {name: 'Spotify: ' + 't'.repeat(150), value: 'spotify:track:unchanged'},
      {name: 'Exact boundary', value: 'q'.repeat(100)},
      {name: 'Ordinary', value: 'ordinary'},
    ];
    const original = structuredClone(suggestions);
    const cache = {wrap: source === 'cache'
      ? vi.fn().mockResolvedValue(suggestions)
      : vi.fn().mockRejectedValue(new SpotifySuggestionsUnavailableError(suggestions, new Error('Spotify unavailable')))};
    const interaction = makeInteraction();

    await new Play(undefined as never, cache as never, {} as never).handleAutocompleteInteraction(interaction as never);

    const choices = interaction.respond.mock.calls[0][0];
    expectValidChoices(choices);
    expect(choices.map((choice: {value: string}) => choice.value)).toEqual([
      'spotify:track:unchanged', 'q'.repeat(100), 'ordinary',
    ]);
    expect(suggestions).toEqual(original);
  });
});
