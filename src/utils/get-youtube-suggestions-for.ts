import got from 'got';

const getYouTubeSuggestionsFor = async (query: string): Promise<string[]> => {
  const [_, suggestions] = await got('https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=', {
    // Autocomplete responses cannot be deferred and expire after three seconds.
    timeout: {request: 1_500},
    retry: {limit: 0},
    searchParams: {
      client: 'firefox',
      ds: 'yt',
      q: query,
    },
  }).json<[string, string[]]>();

  return suggestions;
};

export default getYouTubeSuggestionsFor;
