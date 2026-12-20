/**
 * Smart Search utilities for WatchHive Backend:
 * - Diacritic, middle-dot, and punctuation normalization
 * - Domain stopword / suffix stripping ("walle movie" -> "walle")
 * - Token-length-scaled Damerau-Levenshtein edit distance
 * - Soundex phonetic matching
 * - Two-pass query candidate generation & relevance reranking
 */

export const SEED_TITLES: readonly string[] = [
  'Oppenheimer',
  'Interstellar',
  'Inception',
  'The Dark Knight',
  'The Dark Knight Rises',
  'Batman Begins',
  'The Matrix',
  'The Matrix Reloaded',
  'Pulp Fiction',
  'Fight Club',
  'The Shawshank Redemption',
  'Gladiator',
  'Gladiator II',
  'Shutter Island',
  'The Godfather',
  'The Godfather Part II',
  'Forrest Gump',
  'Goodfellas',
  'The Departed',
  'Django Unchained',
  'Inglourious Basterds',
  'The Prestige',
  'Memento',
  'Parasite',
  'Whiplash',
  'La La Land',
  'Blade Runner 2049',
  'Blade Runner',
  'Dune',
  'Dune: Part Two',
  'Titanic',
  'Avatar',
  'Avatar: The Way of Water',
  'Top Gun',
  'Top Gun: Maverick',
  'Barbie',
  'Everything Everywhere All at Once',
  'Spider-Man',
  'Spider-Man: No Way Home',
  'Spider-Man: Across the Spider-Verse',
  'Spider-Man: Into the Spider-Verse',
  'Avengers',
  'The Avengers',
  'Avengers: Infinity War',
  'Avengers: Endgame',
  'Iron Man',
  'Captain America: Civil War',
  'Thor: Ragnarok',
  'Guardians of the Galaxy',
  'Black Panther',
  'Deadpool',
  'Deadpool & Wolverine',
  'The Batman',
  'Joker',
  'Joker: Folie à Deux',
  'Star Wars: A New Hope',
  'Star Wars: The Empire Strikes Back',
  'Star Wars: Return of the Jedi',
  'Spirited Away',
  'Your Name',
  'Princess Mononoke',
  "Howl's Moving Castle",
  'Mad Max: Fury Road',
  'John Wick',
  'Mission: Impossible',
  'Fast & Furious',
  'Jurassic Park',
  'The Lion King',
  'Inside Out',
  'Inside Out 2',
  'Coco',
  'WALL-E',
  'Up',
  'Ratatouille',
  'Toy Story',
  'Tenet',
  'Knives Out',
  'The Sound of Music',
  'Breaking Bad',
  'Better Call Saul',
  'Game of Thrones',
  'House of the Dragon',
  'Stranger Things',
  'The Last of Us',
  'Succession',
  'Severance',
  'Arcane',
  'Squid Game',
  'Peaky Blinders',
  'Chernobyl',
  'The Boys',
  'Ted Lasso',
  'The Bear',
  'Shogun',
  'The Office',
  'Friends',
  'Black Mirror',
  'True Detective',
  'The Sopranos',
  'The Wire',
  'Dark',
  'Sherlock',
  'Andor',
  'Loki',
  'Fallout',
  'Invincible',
  'Attack on Titan',
  'Death Note',
  'One Piece',
  'Naruto',
  'Jujutsu Kaisen',
  'Chainsaw Man',
  'Solo Leveling',
];

const DOMAIN_STOPWORDS = new Set([
  'movie',
  'movies',
  'film',
  'films',
  'series',
  'show',
  'shows',
  'tv',
  'hd',
  'trailer',
  'cast',
  'full',
  'watch',
  'online',
]);

const COMMON_REPLACEMENTS: Record<string, string> = {
  walle: 'WALL-E',
  spiderman: 'Spider-Man',
  'spider man': 'Spider-Man',
  ironman: 'Iron Man',
  'iron man': 'Iron Man',
  starwars: 'Star Wars',
  'star wars': 'Star Wars',
  topgun: 'Top Gun',
  'top gun': 'Top Gun',
  godfather: 'The Godfather',
  'god father': 'The Godfather',
  xmen: 'X-Men',
  'x men': 'X-Men',
  'dune 2': 'Dune: Part Two',
  'dune part 2': 'Dune: Part Two',
  'stranger thing': 'Stranger Things',
  'squid games': 'Squid Game',
  'peaky blinder': 'Peaky Blinders',
  'last of us': 'The Last of Us',
  'fast and furious': 'Fast & Furious',
};

/**
 * Normalizes text for matching: folds diacritics, strips middle dots/punctuation,
 * lowercases, and collapses whitespace.
 */
export function normalizeText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[·•\-:'".,!?&]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compact normalization removing spaces as well (e.g. "WALL·E" / "WALL-E" -> "walle").
 */
export function normalizeCompact(input: string): string {
  return normalizeText(input).replace(/\s+/g, '');
}

/**
 * Collapses 3+ repeated characters down to 1 (e.g. "oppennnheimer" -> "oppenheimer").
 */
export function collapseRepeatedChars(input: string): string {
  return input.replace(/(.)\1{2,}/g, '$1');
}

/**
 * Strips trailing/intent domain words (e.g. "walle movie" -> "walle").
 */
export function stripDomainSuffixes(input: string): string {
  const tokens = input.trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return input.trim();
  const filtered = tokens.filter((t) => !DOMAIN_STOPWORDS.has(t.toLowerCase()));
  return filtered.length > 0 ? filtered.join(' ') : input.trim();
}

/**
 * Standard American Soundex encoding for phonetic matching.
 */
export function soundex(word: string): string {
  let clean = normalizeText(word).replace(/[^a-z]/g, '');
  if (!clean) return '';

  // Handle common English silent prefixes / phonetic digraphs
  if (clean.startsWith('kn')) clean = clean.slice(1);
  else if (clean.startsWith('wr')) clean = clean.slice(1);
  else if (clean.startsWith('ps')) clean = clean.slice(1);
  else if (clean.startsWith('ph')) clean = 'f' + clean.slice(2);

  const map: Record<string, string> = {
    b: '1', f: '1', p: '1', v: '1',
    c: '2', g: '2', j: '2', k: '2', q: '2', s: '2', x: '2', z: '2',
    d: '3', t: '3',
    l: '4',
    m: '5', n: '5',
    r: '6',
  };

  const first = clean[0].toUpperCase();
  let code = first;
  let prev = map[clean[0]] || '';

  for (let i = 1; i < clean.length && code.length < 4; i++) {
    const ch = clean[i];
    const digit = map[ch] || '';
    if (digit && digit !== prev) {
      code += digit;
    }
    prev = digit;
  }

  return code.padEnd(4, '0');
}

/**
 * Damerau-Levenshtein edit distance (insert, delete, substitute, adjacent transposition).
 */
export function damerauLevenshtein(a: string, b: string): number {
  const s1 = a.toLowerCase();
  const s2 = b.toLowerCase();
  const len1 = s1.length;
  const len2 = s2.length;

  if (s1 === s2) return 0;
  if (len1 === 0) return len2;
  if (len2 === 0) return len1;

  const matrix: number[][] = Array.from({ length: len1 + 1 }, () =>
    new Array<number>(len2 + 1).fill(0)
  );

  for (let i = 0; i <= len1; i++) matrix[i][0] = i;
  for (let j = 0; j <= len2; j++) matrix[0][j] = j;

  for (let i = 1; i <= len1; i++) {
    for (let j = 1; j <= len2; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      matrix[i][j] = Math.min(
        matrix[i - 1][j] + 1,
        matrix[i][j - 1] + 1,
        matrix[i - 1][j - 1] + cost
      );

      if (
        i > 1 &&
        j > 1 &&
        s1[i - 1] === s2[j - 2] &&
        s1[i - 2] === s2[j - 1]
      ) {
        matrix[i][j] = Math.min(matrix[i][j], matrix[i - 2][j - 2] + 1);
      }
    }
  }

  return matrix[len1][len2];
}

/**
 * Scales max allowed edit distance by token length:
 * 0 for <= 3 chars, 1 for 4-6 chars, 2 for 7+ chars.
 */
export function maxEditDistanceForLength(len: number): number {
  if (len <= 3) return 0;
  if (len <= 6) return 1;
  return 2;
}

export function similarity(a: string, b: string): number {
  const s1 = normalizeText(a);
  const s2 = normalizeText(b);
  if (s1 === s2) return 1;
  const maxLen = Math.max(s1.length, s2.length);
  if (maxLen === 0) return 1;
  return Math.max(0, Math.min(1, 1 - damerauLevenshtein(s1, s2) / maxLen));
}

export function tokenSimilarity(query: string, target: string): number {
  const qTokens = normalizeText(query).split(' ').filter(Boolean);
  const tTokens = normalizeText(target).split(' ').filter(Boolean);
  if (qTokens.length === 0 || tTokens.length === 0) return 0;

  let total = 0;
  for (const q of qTokens) {
    let best = 0;
    const qSoundex = q.length >= 4 ? soundex(q) : '';
    for (const t of tTokens) {
      if (t === q) {
        best = 1;
        break;
      }
      if (t.length >= 3 && q.length >= 3 && (t.includes(q) || q.includes(t))) {
        best = Math.max(best, 0.85);
      } else {
        const dist = damerauLevenshtein(q, t);
        const maxAllowed = maxEditDistanceForLength(Math.max(q.length, t.length));
        if (dist <= maxAllowed) {
          best = Math.max(best, similarity(q, t));
        } else if (qSoundex && t.length >= 4 && soundex(t) === qSoundex) {
          best = Math.max(best, 0.72);
        }
      }
    }
    total += best;
  }

  return total / qTokens.length;
}

/**
 * Finds the best matching title from SEED_TITLES if the query looks like a typo.
 * Returns null for short queries (< 3 chars) or exact matches.
 */
export function findBestCorrection(
  rawQuery: string,
  extraTitles: Iterable<string> = []
): string | null {
  const stripped = stripDomainSuffixes(rawQuery);
  const normQuery = normalizeText(stripped);
  const compactQuery = normalizeCompact(stripped);

  if (compactQuery.length < 3) return null;

  const corpus = new Set<string>([...SEED_TITLES, ...extraTitles]);
  let bestTitle: string | null = null;
  let highestScore = 0;

  for (const candidate of corpus) {
    const normCand = normalizeText(candidate);
    const compactCand = normalizeCompact(candidate);

    if (normCand === normQuery || compactCand === compactQuery) {
      return candidate !== rawQuery.trim() ? candidate : null;
    }

    const dist = damerauLevenshtein(compactQuery, compactCand);
    const maxAllowed = maxEditDistanceForLength(
      Math.max(compactQuery.length, compactCand.length)
    );
    const sim = 1 - dist / Math.max(compactQuery.length, compactCand.length);
    const tokSim = tokenSimilarity(normQuery, normCand);
    const combined = Math.max(sim, tokSim * 0.95);

    const soundexMatch =
      compactQuery.length >= 4 &&
      compactCand.length >= 4 &&
      soundex(compactQuery) === soundex(compactCand);

    const passes =
      (maxAllowed > 0 && dist <= maxAllowed) ||
      combined >= 0.78 ||
      (soundexMatch && combined >= 0.65);

    if (passes && combined > highestScore) {
      highestScore = combined;
      bestTitle = candidate;
    }
  }

  return bestTitle;
}

/**
 * Generates ordered fallback query candidates when direct TMDB search returns 0 hits.
 */
export function generateQueryCandidates(
  rawQuery: string,
  extraTitles: Iterable<string> = []
): string[] {
  const trimmed = rawQuery.trim();
  if (trimmed.length < 3) return [];

  const candidates: string[] = [];
  const push = (val: string | null | undefined) => {
    if (!val) return;
    const clean = val.trim();
    if (clean && clean.toLowerCase() !== trimmed.toLowerCase() && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  const stripped = stripDomainSuffixes(trimmed);
  if (stripped.toLowerCase() !== trimmed.toLowerCase()) {
    push(stripped);
  }

  const compactLower = normalizeCompact(stripped);
  const normLower = normalizeText(stripped);
  if (COMMON_REPLACEMENTS[normLower]) push(COMMON_REPLACEMENTS[normLower]);
  if (COMMON_REPLACEMENTS[compactLower]) push(COMMON_REPLACEMENTS[compactLower]);

  push(findBestCorrection(stripped, extraTitles));

  const collapsed = collapseRepeatedChars(stripped);
  if (collapsed !== stripped) {
    push(collapsed);
    push(findBestCorrection(collapsed, extraTitles));
  }

  const cleanedPunct = normalizeText(stripped);
  if (cleanedPunct !== stripped.toLowerCase()) {
    push(cleanedPunct);
  }

  const words = cleanedPunct.split(' ').filter(Boolean);
  if (words.length >= 3) {
    push(words.slice(0, 2).join(' '));
  }

  return candidates;
}

export interface RankableMediaItem {
  title?: string;
  name?: string;
  vote_average?: number;
  poster_path?: string | null;
}

/**
 * Reranks TMDB search results using exact, normalized, prefix, fuzzy, token,
 * popularity (vote_average), and poster signals.
 */
export function rankMediaResults<T extends RankableMediaItem>(
  query: string,
  results: T[]
): T[] {
  if (results.length <= 1) return results;

  const qNorm = normalizeText(stripDomainSuffixes(query));
  const qCompact = normalizeCompact(stripDomainSuffixes(query));

  const scored = results.map((item) => {
    const rawTitle = item.title || item.name || '';
    const tNorm = normalizeText(rawTitle);
    const tCompact = normalizeCompact(rawTitle);
    let score = 0;

    if (tNorm === qNorm || tCompact === qCompact) {
      score += 100;
    } else if (tNorm.startsWith(qNorm) || tCompact.startsWith(qCompact)) {
      score += 75;
    } else if (tNorm.includes(qNorm) || tCompact.includes(qCompact)) {
      score += 55;
    }

    score += similarity(qNorm, tNorm) * 40;
    score += tokenSimilarity(qNorm, tNorm) * 30;

    if (typeof item.vote_average === 'number' && item.vote_average > 0) {
      score += (item.vote_average / 10) * 8;
    }
    if (item.poster_path) {
      score += 5;
    }

    return { item, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}
