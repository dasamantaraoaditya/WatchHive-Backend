import {
  damerauLevenshtein,
  findBestCorrection,
  generateQueryCandidates,
  maxEditDistanceForLength,
  normalizeCompact,
  normalizeText,
  rankMediaResults,
  soundex,
  stripDomainSuffixes,
} from '../../src/utils/smartSearch.js';

describe('WatchHive-Backend SmartSearch', () => {
  test('normalizes punctuation, middle dots, and diacritics', () => {
    expect(normalizeCompact('WALL·E')).toBe('walle');
    expect(normalizeCompact('WALL-E')).toBe('walle');
    expect(normalizeText('Joker: Folie à Deux')).toBe('joker folie a deux');
  });

  test('strips trailing domain suffixes like movie and trailer', () => {
    expect(stripDomainSuffixes('walle movie')).toBe('walle');
    expect(stripDomainSuffixes('inception hd trailer')).toBe('inception');
  });

  test('computes Damerau-Levenshtein distance with transpositions', () => {
    expect(damerauLevenshtein('inception', 'inceptino')).toBe(1);
    expect(damerauLevenshtein('matrix', 'matrx')).toBe(1);
  });

  test('scales max edit distance by token length', () => {
    expect(maxEditDistanceForLength(2)).toBe(0);
    expect(maxEditDistanceForLength(3)).toBe(0);
    expect(maxEditDistanceForLength(5)).toBe(1);
    expect(maxEditDistanceForLength(9)).toBe(2);
  });

  test('encodes phonetic Soundex codes consistently', () => {
    expect(soundex('Tenet')).toBe(soundex('Teneet'));
    expect(soundex('Knives')).toBe(soundex('Nives'));
  });

  test('resolves golden typo cases and rejects short/nonsense queries', () => {
    expect(findBestCorrection('walle')).toBe('WALL-E');
    expect(findBestCorrection('walle movie')).toBe('WALL-E');
    expect(findBestCorrection('spiderman')).toBe('Spider-Man');
    expect(findBestCorrection('inceptin')).toBe('Inception');
    expect(findBestCorrection('avngers')).toBe('Avengers');
    expect(findBestCorrection('up')).toBeNull();
    expect(findBestCorrection('it')).toBeNull();
    expect(findBestCorrection('zxqvbnm')).toBeNull();
  });

  test('generates ordered fallback candidates', () => {
    const candidates = generateQueryCandidates('walle movie');
    expect(candidates).toContain('walle');
    expect(candidates).toContain('WALL-E');
  });

  test('reranks exact, prefix, and higher-rated hits first', () => {
    const ranked = rankMediaResults('dune', [
      { title: 'Dune: Part Two', vote_average: 8.3, poster_path: '/p2.jpg' },
      { title: 'Random Obscure Dune Documentary', vote_average: 4.0, poster_path: null },
      { title: 'Dune', vote_average: 8.0, poster_path: '/p1.jpg' },
    ]);
    expect(ranked[0].title).toBe('Dune');
    expect(ranked[1].title).toBe('Dune: Part Two');
  });
});
