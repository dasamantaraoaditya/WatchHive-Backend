export interface ParsedSearchQuery {
  rawQuery: string;
  cleanQuery: string;
  year?: number;
}

/**
 * Extract an optional release/air year from a search query (e.g. "dune 2021" or "dune (2021)").
 * Only treats trailing 4-digit numbers as a year filter when they fall within [1900, currentYear + 2]
 * and a non-empty title remains, avoiding false positives on titles like "1917" or "Blade Runner 2049".
 */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const trimmed = (rawQuery || '').replace(/\s+/g, ' ').trim();
  if (!trimmed) {
    return { rawQuery: '', cleanQuery: '' };
  }

  const maxYear = new Date().getFullYear() + 2;

  // Match trailing "(YYYY)" or trailing " YYYY"
  const parenMatch = trimmed.match(/^(.*?)\s*\((\d{4})\)\s*$/);
  if (parenMatch) {
    const candidateTitle = parenMatch[1].trim();
    const candidateYear = parseInt(parenMatch[2], 10);
    if (candidateTitle.length >= 1 && candidateYear >= 1900 && candidateYear <= maxYear) {
      return { rawQuery: trimmed, cleanQuery: candidateTitle, year: candidateYear };
    }
  }

  const trailingMatch = trimmed.match(/^(.*?)\s+(\d{4})$/);
  if (trailingMatch) {
    const candidateTitle = trailingMatch[1].trim();
    const candidateYear = parseInt(trailingMatch[2], 10);
    // Require at least 2 characters in remaining title so queries like "a 2020" or "2001" stay intact
    if (candidateTitle.length >= 2 && candidateYear >= 1900 && candidateYear <= maxYear) {
      return { rawQuery: trimmed, cleanQuery: candidateTitle, year: candidateYear };
    }
  }

  return { rawQuery: trimmed, cleanQuery: trimmed };
}

/**
 * Normalize text for comparison: strip Latin combining diacritics, lowercase,
 * unify punctuation & whitespace, while preserving non-Latin letters/numerals.
 */
export function normalizeText(text: string): string {
  if (!text) return '';
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Compact normalized form with all spaces removed (e.g. "Spider-Man" -> "spiderman").
 */
export function normalizeCompact(text: string): string {
  return normalizeText(text).replace(/\s+/g, '');
}

/**
 * Phonetic / transliteration canonical form for cross-script Romanization matching
 * (e.g. "Dasavathaaram" / "Dashavatar" / "Dasavataram" / "dasavatara" -> "dasavataram" / "dasavatar" / "dasavatara").
 */
export function transliterateCanonical(text: string): string {
  const norm = normalizeText(text);
  if (!norm) return '';
  return norm
    .replace(/ph/g, 'f')
    .replace(/kh/g, 'k')
    .replace(/gh/g, 'g')
    .replace(/jh/g, 'j')
    .replace(/th/g, 't')
    .replace(/dh/g, 'd')
    .replace(/bh/g, 'b')
    .replace(/sh/g, 's')
    .replace(/w/g, 'v')
    .replace(/q/g, 'k')
    .replace(/z/g, 's')
    .replace(/ee/g, 'i')
    .replace(/oo/g, 'u')
    .replace(/ou/g, 'u')
    .replace(/ae/g, 'e')
    .replace(/([a-z0-9])\1+/g, '$1')
    .trim();
}

/**
 * Consonant skeleton from transliterated compact text (strips vowels).
 * Useful when vowel lengths/spellings differ in transliterated titles.
 */
export function consonantSkeleton(text: string): string {
  const compact = transliterateCanonical(text).replace(/\s+/g, '');
  if (!compact) return '';
  const skeleton = compact.replace(/[aeiou]/g, '');
  return skeleton.length > 0 ? skeleton : compact;
}

/**
 * Standard O(min(m, n)) space Levenshtein edit distance.
 */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  let prev = a;
  let curr = b;
  if (prev.length > curr.length) {
    prev = b;
    curr = a;
  }

  const row = new Array<number>(prev.length + 1);
  for (let i = 0; i <= prev.length; i++) row[i] = i;

  for (let j = 1; j <= curr.length; j++) {
    let prevDiag = row[0];
    row[0] = j;
    for (let i = 1; i <= prev.length; i++) {
      const temp = row[i];
      const cost = prev[i - 1] === curr[j - 1] ? 0 : 1;
      row[i] = Math.min(row[i] + 1, row[i - 1] + 1, prevDiag + cost);
      prevDiag = temp;
    }
  }
  return row[prev.length];
}

export function levenshteinSimilarity(a: string, b: string): number {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const maxLen = Math.max(a.length, b.length);
  return 1 - levenshteinDistance(a, b) / maxLen;
}

/**
 * Generate up to 3 fallback query variants for TMDb when the primary query yields weak/few results.
 * Targets diacritic/punctuation cleanup, common Romanization differences (t/th, s/sh), and prefix fallback.
 */
export function generateQueryVariants(cleanQuery: string): string[] {
  const trimmed = cleanQuery.trim();
  if (!trimmed) return [];

  const variants: string[] = [];
  const seen = new Set<string>([trimmed.toLowerCase()]);

  const addVariant = (v: string) => {
    const cleaned = v.replace(/\s+/g, ' ').trim();
    if (cleaned.length >= 3 && !seen.has(cleaned.toLowerCase())) {
      seen.add(cleaned.toLowerCase());
      variants.push(cleaned);
    }
  };

  // 1. Diacritic/punctuation-normalized form
  const norm = normalizeText(trimmed);
  addVariant(norm);

  // 2. Transliteration canonical form (e.g. "dashavatara" -> "dasavatara")
  const translit = transliterateCanonical(trimmed);
  addVariant(translit);

  // 3. Aspirated consonant expansion for single/long words (e.g. "dasavatara" -> "dasavathara")
  if (norm.length >= 6 && !norm.includes(' ')) {
    if (norm.includes('t') && !norm.includes('th')) {
      addVariant(norm.replace(/t/g, 'th'));
    } else if (norm.includes('s') && !norm.includes('sh')) {
      addVariant(norm.replace(/s/g, 'sh'));
    }
  }

  // 4. Prefix truncation on the longest ASCII word (e.g. "dasavatara" -> "dasava")
  // TMDb /search/* performs prefix matching on tokens, so a 5-6 char prefix catches spelling variations.
  const words = translit.split(' ').filter((w) => /^[a-z0-9]+$/.test(w));
  const longestWord = words.reduce((a, b) => (b.length > a.length ? b : a), '');
  if (longestWord.length >= 7) {
    const prefixLen = Math.max(5, Math.min(6, Math.floor(longestWord.length * 0.6)));
    addVariant(longestWord.slice(0, prefixLen));
  }

  return variants.slice(0, 3);
}

/**
 * Compute title relevance score in [0, 1000] for a single candidate title against cleanQuery.
 */
export function computeTitleRelevance(title: string, cleanQuery: string): number {
  const tNorm = normalizeText(title);
  const qNorm = normalizeText(cleanQuery);
  if (!tNorm || !qNorm) return 0;

  if (tNorm === qNorm) return 1000;

  const tCompact = tNorm.replace(/\s+/g, '');
  const qCompact = qNorm.replace(/\s+/g, '');
  if (tCompact === qCompact) return 980;

  const tTrans = transliterateCanonical(title);
  const qTrans = transliterateCanonical(cleanQuery);
  const tTransCompact = tTrans.replace(/\s+/g, '');
  const qTransCompact = qTrans.replace(/\s+/g, '');

  if (tTransCompact === qTransCompact) return 920;

  let best = 0;

  // Starts-with match
  if (tNorm.startsWith(qNorm) || tCompact.startsWith(qCompact)) {
    const ratio = Math.min(1, qCompact.length / Math.max(1, tCompact.length));
    best = Math.max(best, 720 + 120 * ratio);
  }

  // All query words present in title
  const qWords = qNorm.split(' ').filter(Boolean);
  const tWords = tNorm.split(' ').filter(Boolean);
  if (qWords.length > 0 && tWords.length > 0) {
    const tWordSet = new Set(tWords);
    const exactWordMatches = qWords.filter((w) => tWordSet.has(w)).length;
    if (exactWordMatches === qWords.length) {
      const coverage = Math.min(1, qWords.length / tWords.length);
      best = Math.max(best, 620 + 80 * coverage);
    } else if (exactWordMatches > 0) {
      best = Math.max(best, 250 * (exactWordMatches / qWords.length));
    }
  }

  // Transliterated prefix match (either direction when shorter >= 5 chars)
  const minTransLen = Math.min(tTransCompact.length, qTransCompact.length);
  if (
    minTransLen >= 5 &&
    (tTransCompact.startsWith(qTransCompact) || qTransCompact.startsWith(tTransCompact))
  ) {
    const ratio = minTransLen / Math.max(1, Math.max(tTransCompact.length, qTransCompact.length));
    best = Math.max(best, 560 + 120 * ratio);
  }

  // Substring match
  if (tNorm.includes(qNorm) || tCompact.includes(qCompact)) {
    const ratio = Math.min(1, qCompact.length / Math.max(1, tCompact.length));
    best = Math.max(best, 480 + 80 * ratio);
  }

  // Fuzzy similarity on transliterated compact strings
  const transSim = levenshteinSimilarity(tTransCompact, qTransCompact);
  if (transSim >= 0.58) {
    best = Math.max(best, 560 * transSim);
  }

  // Token-level fuzzy match (helps when query matches one word of a longer title)
  const tTransWords = tTrans.split(' ').filter(Boolean);
  if (tTransWords.length > 0 && qTransCompact.length >= 4) {
    let bestWordSim = 0;
    for (const w of tTransWords) {
      const sim = levenshteinSimilarity(w, qTransCompact);
      if (sim > bestWordSim) bestWordSim = sim;
    }
    if (bestWordSim >= 0.65) {
      best = Math.max(best, 480 * bestWordSim);
    }
  }

  // Consonant skeleton similarity / prefix match
  const tSkel = consonantSkeleton(title);
  const qSkel = consonantSkeleton(cleanQuery);
  if (tSkel.length >= 3 && qSkel.length >= 3) {
    const skelSim = levenshteinSimilarity(tSkel, qSkel);
    if (skelSim >= 0.65) {
      best = Math.max(best, 440 * skelSim);
    } else if (tSkel.startsWith(qSkel) || qSkel.startsWith(tSkel)) {
      const ratio = Math.min(tSkel.length, qSkel.length) / Math.max(tSkel.length, qSkel.length);
      best = Math.max(best, 380 * ratio + 60);
    }
  }

  return best;
}

/**
 * Score a TMDb search item combining title relevance, year match, and prominence/metadata quality.
 */
export function scoreSearchResult(item: Record<string, any>, parsedQuery: ParsedSearchQuery): number {
  const primaryTitle = item.title || item.name || '';
  const originalTitle = item.original_title || item.original_name || '';

  const computeBestTitleRel = (title: string): number => {
    const cleanRel = computeTitleRelevance(title, parsedQuery.cleanQuery);
    if (parsedQuery.rawQuery && parsedQuery.rawQuery !== parsedQuery.cleanQuery) {
      return Math.max(cleanRel, computeTitleRelevance(title, parsedQuery.rawQuery));
    }
    return cleanRel;
  };

  const primaryRel = computeBestTitleRel(primaryTitle);
  const originalRel =
    originalTitle && originalTitle !== primaryTitle
      ? computeBestTitleRel(originalTitle) - 5
      : 0;

  let score = Math.max(primaryRel, originalRel);

  // De-prioritize person entries in multi-search relative to movies/TV of equal name match
  if (item.media_type === 'person') {
    score -= 120;
  }

  // Year boost if user specified a year
  if (parsedQuery.year) {
    const dateStr: string = item.release_date || item.first_air_date || '';
    const itemYear = dateStr.length >= 4 ? parseInt(dateStr.slice(0, 4), 10) : NaN;
    if (!Number.isNaN(itemYear)) {
      if (itemYear === parsedQuery.year) {
        score += 250;
      } else if (Math.abs(itemYear - parsedQuery.year) === 1) {
        score += 80;
      }
    }
  }

  // Prominence & completeness signals (bounded so relevance still dominates)
  const voteCount = Math.max(0, Number(item.vote_count) || 0);
  const popularity = Math.max(0, Number(item.popularity) || 0);
  score += Math.log10(voteCount + 1) * 28;
  score += Math.log10(popularity + 1) * 18;

  if (item.poster_path || item.profile_path) {
    score += 25;
  }
  if (item.overview && String(item.overview).trim().length > 0) {
    score += 10;
  }
  if (voteCount === 0 && !item.poster_path && !item.profile_path) {
    score -= 40;
  }

  return score;
}

/**
 * Deduplicate items by media_type + id and rank them by smart relevance + prominence.
 */
export function deduplicateAndRankResults<T extends Record<string, any>>(
  items: T[],
  rawQuery: string,
  defaultMediaType?: 'movie' | 'tv'
): T[] {
  const parsed = parseSearchQuery(rawQuery);
  const deduped = new Map<string, T>();

  for (const item of items) {
    if (!item || item.id === undefined || item.id === null) continue;
    const mediaType = item.media_type || defaultMediaType || 'unknown';
    const key = `${mediaType}:${item.id}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, item);
    } else {
      // Keep whichever entry has richer metadata (poster/profile or higher vote_count)
      const existingScore = (existing.poster_path || existing.profile_path ? 1 : 0) + (existing.vote_count || 0);
      const candidateScore = (item.poster_path || item.profile_path ? 1 : 0) + (item.vote_count || 0);
      if (candidateScore > existingScore) {
        deduped.set(key, item);
      }
    }
  }

  return Array.from(deduped.values())
    .map((item) => ({ item, score: scoreSearchResult(item, parsed) }))
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

/**
 * Determine whether an initial result set already contains a strong title match and enough candidates.
 */
export function hasStrongSearchMatches(items: any[], cleanQuery: string): boolean {
  if (!items || items.length < 5) return false;
  let bestRelevance = 0;
  for (const item of items.slice(0, 10)) {
    const primary = item.title || item.name || '';
    const orig = item.original_title || item.original_name || '';
    const rel = Math.max(
      computeTitleRelevance(primary, cleanQuery),
      orig ? computeTitleRelevance(orig, cleanQuery) : 0
    );
    if (rel > bestRelevance) bestRelevance = rel;
    if (bestRelevance >= 600) return true;
  }
  return false;
}
