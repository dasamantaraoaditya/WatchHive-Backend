import express, { Request, Response } from 'express';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { lists, listItems, users } from '../db/schema.js';
import tmdbService from '../services/tmdb.service.js';

const router = express.Router();

export const SITE_ORIGIN = 'https://www.watchershive.com';
export const DEFAULT_OG_IMAGE = `${SITE_ORIGIN}/og-banner.png`;
export const IOS_APP_STORE_ID = '6824903815';
export const IOS_STORE_URL = `https://apps.apple.com/app/watchershive/id${IOS_APP_STORE_ID}`;
export const ANDROID_PACKAGE = 'com.watchhive.watchhive_mobile';
export const ANDROID_STORE_URL = `https://play.google.com/store/apps/details?id=${ANDROID_PACKAGE}`;

export interface SitemapUrlEntry {
    loc: string;
    lastmod?: string;
    changefreq: 'always' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'never';
    priority: string;
}

export interface SeoMetadataPayload {
    title: string;
    description: string;
    canonicalPath: string;
    canonicalUrl: string;
    image: string;
    imageAlt: string;
    ogType: 'website' | 'video.movie' | 'video.tv_show' | 'profile' | 'article';
    noindex: boolean;
    keywords: string;
    iosAppArgument: string;
    headline: string;
    bodySummary: string;
    jsonLd: Record<string, unknown> | Record<string, unknown>[];
}

const LEGACY_TO_WATCHHIVE_ROOTS = new Set([
    '/signup',
    '/login',
    '/verify-email',
    '/privacy',
    '/terms',
    '/support',
    '/feed',
    '/rankings',
    '/year-review',
    '/forgot-password',
    '/reset-password',
]);

export function escapeXml(value: string): string {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

export function normalizeCanonicalPath(rawPath: string): string {
    const cleanInput = (rawPath || '/').split('?')[0].split('#')[0].trim() || '/';
    let normalized = cleanInput.startsWith('/') ? cleanInput : `/${cleanInput}`;
    if (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }

    if (normalized === '/watchers-hive' || normalized === '/watcher-hive') {
        return '/watch-hive';
    }
    if (normalized.startsWith('/watchers-hive/')) {
        normalized = normalized.replace('/watchers-hive/', '/watch-hive/');
    } else if (normalized.startsWith('/watcher-hive/')) {
        normalized = normalized.replace('/watcher-hive/', '/watch-hive/');
    }

    if (normalized === '/movie/' || /^\/movie\/(\d+)$/.test(normalized)) {
        return `/watch-hive/details${normalized}`;
    }
    if (normalized === '/tv/' || /^\/tv\/(\d+)$/.test(normalized)) {
        return `/watch-hive/details${normalized}`;
    }
    if (normalized.startsWith('/details/')) {
        return `/watch-hive${normalized}`;
    }
    if (normalized.startsWith('/profile/')) {
        return `/watch-hive${normalized}`;
    }
    if (normalized.startsWith('/user/')) {
        return `/watch-hive/profile/${normalized.slice('/user/'.length)}`;
    }
    if (normalized.startsWith('/watch-hive/user/')) {
        return `/watch-hive/profile/${normalized.slice('/watch-hive/user/'.length)}`;
    }
    if (normalized.startsWith('/rankings/')) {
        return `/watch-hive${normalized}`;
    }
    if (normalized.startsWith('/year-review/')) {
        return `/watch-hive${normalized}`;
    }
    if (LEGACY_TO_WATCHHIVE_ROOTS.has(normalized)) {
        return `/watch-hive${normalized}`;
    }

    return normalized;
}

export function buildBaseWebGraph(): Record<string, unknown>[] {
    return [
        {
            '@type': 'Organization',
            '@id': `${SITE_ORIGIN}/#organization`,
            name: 'WatchersHive',
            alternateName: ['WatchHive', 'Watchers Hive'],
            url: SITE_ORIGIN,
            logo: {
                '@type': 'ImageObject',
                url: `${SITE_ORIGIN}/icons/icon-512x512.png`,
                width: 512,
                height: 512,
            },
            contactPoint: {
                '@type': 'ContactPoint',
                email: 'watchershive@gmail.com',
                contactType: 'customer support',
            },
            sameAs: [IOS_STORE_URL, ANDROID_STORE_URL],
        },
        {
            '@type': 'WebSite',
            '@id': `${SITE_ORIGIN}/#website`,
            url: SITE_ORIGIN,
            name: 'WatchersHive',
            alternateName: ['WatchHive', 'Watchers Hive'],
            publisher: { '@id': `${SITE_ORIGIN}/#organization` },
            potentialAction: {
                '@type': 'SearchAction',
                target: {
                    '@type': 'EntryPoint',
                    urlTemplate: `${SITE_ORIGIN}/watch-hive/search?q={search_term_string}`,
                },
                'query-input': 'required name=search_term_string',
            },
        },
        {
            '@type': 'SoftwareApplication',
            '@id': `${SITE_ORIGIN}/#app`,
            name: 'WatchersHive',
            alternateName: ['WatchHive', 'WatchersHive Mobile'],
            applicationCategory: 'EntertainmentApplication',
            operatingSystem: 'Web, iOS, Android',
            url: SITE_ORIGIN,
            downloadUrl: [IOS_STORE_URL, ANDROID_STORE_URL],
            installUrl: [IOS_STORE_URL, ANDROID_STORE_URL, `${SITE_ORIGIN}/watch-hive/signup`],
            offers: {
                '@type': 'Offer',
                price: '0',
                priceCurrency: 'USD',
            },
            description:
                'Track every movie, TV series, anime, and K-drama you watch. Rate in 0.5 increments, compare taste with MindLens, curate ranked stacks, and share with friends.',
            screenshot: DEFAULT_OG_IMAGE,
            publisher: { '@id': `${SITE_ORIGIN}/#organization` },
        },
    ];
}

export function resolveStaticRouteSeo(normalizedPath: string): SeoMetadataPayload {
    const baseKeywords =
        'WatchersHive, WatchHive, movie tracker, TV show tracker, anime tracker, K-drama tracker, episode tracker, watchlist app, MindLens, film diary, movie ratings, ranked stacks';

    const makePayload = (partial: Partial<SeoMetadataPayload> & {
        title: string;
        description: string;
        canonicalPath: string;
        headline: string;
        bodySummary: string;
    }): SeoMetadataPayload => {
        const canonicalUrl = partial.canonicalPath === '/' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${partial.canonicalPath}`;
        return {
            ogType: 'website',
            noindex: false,
            image: DEFAULT_OG_IMAGE,
            imageAlt: 'WatchersHive — Social Movie, TV, Anime & K-Drama Tracker',
            keywords: baseKeywords,
            iosAppArgument: canonicalUrl,
            jsonLd: {
                '@context': 'https://schema.org',
                '@graph': [
                    ...buildBaseWebGraph(),
                    {
                        '@type': 'WebPage',
                        url: canonicalUrl,
                        name: partial.title,
                        description: partial.description,
                        isPartOf: { '@id': `${SITE_ORIGIN}/#website` },
                    },
                ],
            },
            ...partial,
            canonicalUrl,
        };
    };

    if (normalizedPath === '/' || normalizedPath === '/watch-hive') {
        return makePayload({
            title: 'WatchersHive — Track Movies, Anime, K-Drama & TV Series',
            description:
                'WatchersHive (WatchHive) is your ad-free social cinema diary. Track movies, TV episodes, anime, and K-dramas, share reviews and ratings, follow the social feed with cinema news, rank lists, explore MindLens insights, and share year-end reviews on Web, iOS & Android.',
            canonicalPath: '/',
            headline: 'Track Every Frame. Share the Buzz.',
            bodySummary:
                'Log movies, TV series, anime, and K-dramas on Web, iOS, and Android. Build custom ranked stacks, explore MindLens taste analytics, follow friends, and sync effortlessly even offline.',
        });
    }

    if (normalizedPath === '/watch-hive/support') {
        return makePayload({
            title: 'Support & Help Center — WatchersHive',
            description:
                'Get help with WatchersHive on Web, iOS, and Android. Troubleshooting, app downloads, privacy controls, and direct support.',
            canonicalPath: '/watch-hive/support',
            headline: 'WatchersHive Support & Help Center',
            bodySummary:
                'Browse FAQs, report bugs or missing movie data, request features, or download WatchersHive on Apple App Store and Google Play.',
            jsonLd: {
                '@context': 'https://schema.org',
                '@graph': [
                    ...buildBaseWebGraph(),
                    {
                        '@type': 'FAQPage',
                        mainEntity: [
                            {
                                '@type': 'Question',
                                name: 'Is WatchersHive free to use?',
                                acceptedAnswer: {
                                    '@type': 'Answer',
                                    text: 'Yes. WatchersHive is 100% free and ad-free across Web PWA, iOS, and Android.',
                                },
                            },
                            {
                                '@type': 'Question',
                                name: 'What can I track on WatchersHive?',
                                acceptedAnswer: {
                                    '@type': 'Answer',
                                    text: 'You can track movies, TV series with season and episode progress, anime, K-dramas, watchlists, friend recommendations, and custom ranked stacks.',
                                },
                            },
                            {
                                '@type': 'Question',
                                name: 'Where can I download the WatchersHive mobile app?',
                                acceptedAnswer: {
                                    '@type': 'Answer',
                                    text: `Download WatchersHive on the Apple App Store (${IOS_STORE_URL}) or Google Play Store (${ANDROID_STORE_URL}).`,
                                },
                            },
                        ],
                    },
                ],
            },
        });
    }

    if (normalizedPath === '/watch-hive/privacy') {
        return makePayload({
            title: 'Privacy Policy — WatchersHive',
            description: 'Read how WatchersHive protects your watch history, MindLens analytics, and profile visibility controls.',
            canonicalPath: '/watch-hive/privacy',
            headline: 'WatchersHive Privacy Policy',
            bodySummary: 'WatchersHive puts you in control of your watch logs with Public, Followers-Only, and Strict Private visibility modes.',
        });
    }

    if (normalizedPath === '/watch-hive/terms') {
        return makePayload({
            title: 'Terms of Service — WatchersHive',
            description: 'Review the WatchersHive Terms of Service, community standards, and TMDb attribution.',
            canonicalPath: '/watch-hive/terms',
            headline: 'WatchersHive Terms of Service',
            bodySummary: 'Community guidelines, account rules, and attribution for the WatchersHive web and mobile apps.',
        });
    }

    if (normalizedPath === '/watch-hive/signup') {
        return makePayload({
            title: 'Join WatchersHive — Create Your Free Cinema Diary',
            description:
                'Sign up free on WatchersHive to log movies, track episodes, share ranked stacks, and discover what friends are watching.',
            canonicalPath: '/watch-hive/signup',
            headline: 'Join the WatchersHive Community',
            bodySummary: 'Create your free account in seconds with email code, Google, or Apple Sign-In.',
        });
    }

    if (normalizedPath === '/watch-hive/login') {
        return makePayload({
            title: 'Sign In to WatchersHive',
            description: 'Sign in to your WatchersHive account on Web, iOS, or Android to sync your watchlist, ratings, and friends feed.',
            canonicalPath: '/watch-hive/login',
            headline: 'Sign In to WatchersHive',
            bodySummary: 'Access your movies, episode tracker, rankings, and MindLens insights.',
        });
    }

    // Authenticated or transactional routes — never index in search results
    return makePayload({
        title: 'WatchersHive — Social Movie & TV Tracker',
        description: 'Sign in to view your personalized WatchersHive cinema feed, entries, and MindLens analytics.',
        canonicalPath: normalizedPath,
        headline: 'WatchersHive',
        bodySummary: 'Social movie, anime, K-drama, and TV tracker.',
        noindex: true,
    });
}

export function buildSitemapXml(urls: SitemapUrlEntry[]): string {
    const items = urls
        .map((entry) => {
            const lastmodTag = entry.lastmod ? `\n    <lastmod>${escapeXml(entry.lastmod)}</lastmod>` : '';
            return `  <url>
    <loc>${escapeXml(entry.loc)}</loc>${lastmodTag}
    <changefreq>${entry.changefreq}</changefreq>
    <priority>${entry.priority}</priority>
  </url>`;
        })
        .join('\n');

    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items}
</urlset>`;
}

function toIsoDate(value?: Date | string | null): string | undefined {
    if (!value) return undefined;
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return undefined;
    return d.toISOString().split('T')[0];
}

function resolvePublicImageUrl(url?: string | null): string {
    if (!url || typeof url !== 'string') return DEFAULT_OG_IMAGE;
    if (url.startsWith('http://') || url.startsWith('https://')) return url;
    if (url.startsWith('/')) return `${SITE_ORIGIN}${url}`;
    return DEFAULT_OG_IMAGE;
}

/**
 * GET /api/v1/seo/metadata?path=/watch-hive/details/movie/550
 * Resolves dynamic OpenGraph, Canonical, and Schema.org JSON-LD metadata
 * for crawlers and social link unfurlers.
 */
router.get('/metadata', async (req: Request, res: Response): Promise<void> => {
    const rawPath = typeof req.query.path === 'string' ? req.query.path : '/';
    const normalizedPath = normalizeCanonicalPath(rawPath);

    res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=900, stale-while-revalidate=3600');

    try {
        // 1. Movie / TV details route: /watch-hive/details/:mediaType/:tmdbId
        const mediaMatch = normalizedPath.match(/^\/watch-hive\/details\/(movie|tv)\/(\d+)$/i);
        if (mediaMatch) {
            const mediaType = mediaMatch[1].toLowerCase() as 'movie' | 'tv';
            const tmdbId = parseInt(mediaMatch[2], 10);

            try {
                if (mediaType === 'movie') {
                    const details = await tmdbService.getMovieDetails(tmdbId);
                    const year = (details.release_date || '').slice(0, 4);
                    const titleWithYear = year ? `${details.title} (${year})` : details.title;
                    const genres = (details.genres || []).map((g) => g.name).filter(Boolean);
                    const rawCast = ((details as unknown as { credits?: { cast?: Array<{ name?: string }> } }).credits?.cast || []);
                    const cast = rawCast
                        .filter((c) => Boolean(c?.name))
                        .slice(0, 6)
                        .map((c) => ({
                            '@type': 'Person',
                            name: c.name!,
                        }));
                    const image = details.backdrop_path
                        ? `https://image.tmdb.org/t/p/w1280${details.backdrop_path}`
                        : details.poster_path
                        ? `https://image.tmdb.org/t/p/w780${details.poster_path}`
                        : DEFAULT_OG_IMAGE;
                    const description =
                        details.overview?.trim().slice(0, 260) ||
                        `Track ${titleWithYear} on WatchersHive — read ratings, cast, streaming options, and log your watch.`;
                    const canonicalPath = `/watch-hive/details/movie/${tmdbId}`;
                    const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`;

                    res.json({
                        title: `${titleWithYear} — Ratings, Cast & Where to Watch | WatchersHive`,
                        description,
                        canonicalPath,
                        canonicalUrl,
                        image,
                        imageAlt: `${titleWithYear} on WatchersHive`,
                        ogType: 'video.movie',
                        noindex: false,
                        keywords: `${details.title}, ${titleWithYear}, ${genres.join(', ')}, WatchersHive, WatchHive, where to watch ${details.title}, ratings, reviews`,
                        iosAppArgument: canonicalUrl,
                        headline: titleWithYear,
                        bodySummary: description,
                        jsonLd: {
                            '@context': 'https://schema.org',
                            '@graph': [
                                ...buildBaseWebGraph(),
                                {
                                    '@type': 'Movie',
                                    url: canonicalUrl,
                                    name: details.title,
                                    datePublished: details.release_date || undefined,
                                    description,
                                    image,
                                    genre: genres,
                                    actor: cast.length > 0 ? cast : undefined,
                                    aggregateRating:
                                        details.vote_count && details.vote_average
                                            ? {
                                                  '@type': 'AggregateRating',
                                                  ratingValue: Number(details.vote_average.toFixed(1)),
                                                  bestRating: 10,
                                                  worstRating: 0,
                                                  ratingCount: details.vote_count,
                                              }
                                            : undefined,
                                },
                            ],
                        },
                    } satisfies SeoMetadataPayload);
                    return;
                }

                const details = await tmdbService.getTVShowDetails(tmdbId);
                const year = (details.first_air_date || '').slice(0, 4);
                const titleWithYear = year ? `${details.name} (${year})` : details.name;
                const genres = (details.genres || []).map((g) => g.name).filter(Boolean);
                const image = details.backdrop_path
                    ? `https://image.tmdb.org/t/p/w1280${details.backdrop_path}`
                    : details.poster_path
                    ? `https://image.tmdb.org/t/p/w780${details.poster_path}`
                    : DEFAULT_OG_IMAGE;
                const description =
                    details.overview?.trim().slice(0, 260) ||
                    `Track episodes and seasons of ${titleWithYear} on WatchersHive — ratings, cast, where to watch, and friend reviews.`;
                const canonicalPath = `/watch-hive/details/tv/${tmdbId}`;
                const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`;

                res.json({
                    title: `${titleWithYear} — Episodes, Ratings & Streaming | WatchersHive`,
                    description,
                    canonicalPath,
                    canonicalUrl,
                    image,
                    imageAlt: `${titleWithYear} on WatchersHive`,
                    ogType: 'video.tv_show',
                    noindex: false,
                    keywords: `${details.name}, ${titleWithYear}, ${genres.join(', ')}, WatchersHive, WatchHive, episode tracker, where to watch ${details.name}`,
                    iosAppArgument: canonicalUrl,
                    headline: titleWithYear,
                    bodySummary: description,
                    jsonLd: {
                        '@context': 'https://schema.org',
                        '@graph': [
                            ...buildBaseWebGraph(),
                            {
                                '@type': 'TVSeries',
                                url: canonicalUrl,
                                name: details.name,
                                startDate: details.first_air_date || undefined,
                                numberOfSeasons: details.number_of_seasons || undefined,
                                numberOfEpisodes: details.number_of_episodes || undefined,
                                description,
                                image,
                                genre: genres,
                                aggregateRating:
                                    details.vote_count && details.vote_average
                                        ? {
                                              '@type': 'AggregateRating',
                                              ratingValue: Number(details.vote_average.toFixed(1)),
                                              bestRating: 10,
                                              worstRating: 0,
                                              ratingCount: details.vote_count,
                                          }
                                        : undefined,
                            },
                        ],
                    },
                } satisfies SeoMetadataPayload);
                return;
            } catch {
                const fallbackUrl = `${SITE_ORIGIN}${normalizedPath}`;
                res.json({
                    title: 'Movie & TV Details | WatchersHive',
                    description: 'Discover ratings, cast, episode guides, and where to watch on WatchersHive.',
                    canonicalPath: normalizedPath,
                    canonicalUrl: fallbackUrl,
                    image: DEFAULT_OG_IMAGE,
                    imageAlt: 'WatchersHive',
                    ogType: 'website',
                    noindex: false,
                    keywords: 'WatchersHive, WatchHive, movies, TV series, ratings, streaming',
                    iosAppArgument: fallbackUrl,
                    headline: 'WatchersHive Title Details',
                    bodySummary: 'Track ratings, cast, and streaming options on WatchersHive.',
                    jsonLd: { '@context': 'https://schema.org', '@graph': buildBaseWebGraph() },
                } satisfies SeoMetadataPayload);
                return;
            }
        }

        // 2. User profile route: /watch-hive/profile/:identifier
        const profileMatch = normalizedPath.match(/^\/watch-hive\/profile\/([^/]+)$/i);
        if (profileMatch) {
            const identifier = decodeURIComponent(profileMatch[1]);
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(identifier);

            const [user] = await db
                .select({
                    id: users.id,
                    username: users.username,
                    displayName: users.displayName,
                    bio: users.bio,
                    profilePictureUrl: users.profilePictureUrl,
                    isPrivate: users.isPrivate,
                    privacyLevel: users.privacyLevel,
                })
                .from(users)
                .where(
                    isUuid
                        ? eq(users.id, identifier)
                        : sql`LOWER(${users.username}) = LOWER(${identifier})`
                )
                .limit(1);

            if (!user || user.isPrivate || user.privacyLevel !== 'PUBLIC') {
                const safePath = normalizedPath;
                const safeUrl = `${SITE_ORIGIN}${safePath}`;
                res.json({
                    title: 'Watcher Profile — WatchersHive',
                    description: 'View watcher profiles, cinema taste, and ranked stacks on WatchersHive.',
                    canonicalPath: safePath,
                    canonicalUrl: safeUrl,
                    image: DEFAULT_OG_IMAGE,
                    imageAlt: 'WatchersHive Watcher Profile',
                    ogType: 'profile',
                    noindex: true,
                    keywords: 'WatchersHive, WatchHive, profile, film diary',
                    iosAppArgument: safeUrl,
                    headline: 'Watcher Profile on WatchersHive',
                    bodySummary: 'Sign in on WatchersHive to connect with fellow film & series watchers.',
                    jsonLd: { '@context': 'https://schema.org', '@graph': buildBaseWebGraph() },
                } satisfies SeoMetadataPayload);
                return;
            }

            const canonicalPath = `/watch-hive/profile/${encodeURIComponent(user.username)}`;
            const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`;
            const label = user.displayName ? `${user.displayName} (@${user.username})` : `@${user.username}`;
            const description =
                user.bio?.trim().slice(0, 220) ||
                `Explore ${label}'s watched movies, TV series, ratings, and ranked stacks on WatchersHive.`;
            const avatarImage = resolvePublicImageUrl(user.profilePictureUrl);

            res.json({
                title: `${label} — Cinema Profile & Rankings | WatchersHive`,
                description,
                canonicalPath,
                canonicalUrl,
                image: avatarImage,
                imageAlt: `${label} on WatchersHive`,
                ogType: 'profile',
                noindex: false,
                keywords: `${user.username}, ${user.displayName || ''}, WatchersHive profile, movie diary, watchlist`,
                iosAppArgument: canonicalUrl,
                headline: `${label} on WatchersHive`,
                bodySummary: description,
                jsonLd: {
                    '@context': 'https://schema.org',
                    '@graph': [
                        ...buildBaseWebGraph(),
                        {
                            '@type': 'ProfilePage',
                            url: canonicalUrl,
                            name: `${label} on WatchersHive`,
                            description,
                            mainEntity: {
                                '@type': 'Person',
                                name: user.displayName || user.username,
                                alternateName: `@${user.username}`,
                                description,
                                image: avatarImage,
                                url: canonicalUrl,
                            },
                        },
                    ],
                },
            } satisfies SeoMetadataPayload);
            return;
        }

        // 3. Shared Public Ranking Stack: /watch-hive/rankings/:stackId
        const stackMatch = normalizedPath.match(/^\/watch-hive\/rankings\/([^/]+)$/i);
        if (stackMatch) {
            const stackId = stackMatch[1];
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(stackId);
            if (isUuid) {
                const stack = await db.query.lists.findFirst({
                    where: eq(lists.id, stackId),
                    with: {
                        items: {
                            orderBy: asc(listItems.orderIndex),
                            limit: 10,
                        },
                    },
                });

                if (stack && stack.isPublic) {
                    const [owner] = await db
                        .select({
                            username: users.username,
                            displayName: users.displayName,
                            isPrivate: users.isPrivate,
                            privacyLevel: users.privacyLevel,
                            showRankings: users.showRankings,
                        })
                        .from(users)
                        .where(eq(users.id, stack.userId))
                        .limit(1);

                    if (owner && !owner.isPrivate && owner.privacyLevel === 'PUBLIC' && owner.showRankings !== false) {
                        const canonicalPath = `/watch-hive/rankings/${stack.id}`;
                        const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`;
                        const ownerHandle = `@${owner.username}`;
                        const titleSummaries = await Promise.all(
                            (stack.items || []).slice(0, 5).map(async (item) => {
                                try {
                                    const media = await tmdbService.getMediaSummary(
                                        item.tmdbId,
                                        item.mediaType === 'tv' ? 'tv' : 'movie'
                                    );
                                    return media
                                        ? {
                                              title: media.title,
                                              poster: media.poster_path
                                                  ? `https://image.tmdb.org/t/p/w780${media.poster_path}`
                                                  : null,
                                              url: `${SITE_ORIGIN}/watch-hive/details/${media.media_type}/${item.tmdbId}`,
                                          }
                                        : null;
                                } catch {
                                    return null;
                                }
                            })
                        );
                        const validTitles = titleSummaries.filter((t): t is NonNullable<typeof t> => Boolean(t));
                        const topImage = validTitles.find((t) => t.poster)?.poster || DEFAULT_OG_IMAGE;
                        const description =
                            stack.description?.trim().slice(0, 220) ||
                            `Check out "${stack.name}" curated by ${ownerHandle} on WatchersHive${
                                validTitles.length > 0 ? `: ${validTitles.map((t) => t.title).join(', ')}` : ''
                            }.`;

                        res.json({
                            title: `${stack.name} by ${ownerHandle} — Ranked Stack | WatchersHive`,
                            description,
                            canonicalPath,
                            canonicalUrl,
                            image: topImage,
                            imageAlt: `${stack.name} curated by ${ownerHandle}`,
                            ogType: 'article',
                            noindex: false,
                            keywords: `${stack.name}, ${owner.username}, movie rankings, WatchersHive stacks, top movies list`,
                            iosAppArgument: canonicalUrl,
                            headline: `${stack.name} — Ranked by ${ownerHandle}`,
                            bodySummary: description,
                            jsonLd: {
                                '@context': 'https://schema.org',
                                '@graph': [
                                    ...buildBaseWebGraph(),
                                    {
                                        '@type': 'ItemList',
                                        name: stack.name,
                                        description,
                                        url: canonicalUrl,
                                        numberOfItems: stack.items?.length || validTitles.length,
                                        itemListElement: validTitles.map((item, idx) => ({
                                            '@type': 'ListItem',
                                            position: idx + 1,
                                            name: item.title,
                                            url: item.url,
                                        })),
                                    },
                                ],
                            },
                        } satisfies SeoMetadataPayload);
                        return;
                    }
                }
            }

            const privateStackUrl = `${SITE_ORIGIN}${normalizedPath}`;
            res.json({
                title: 'Ranked Stack — WatchersHive',
                description: 'Discover curated movie, TV, and anime leaderboards on WatchersHive.',
                canonicalPath: normalizedPath,
                canonicalUrl: privateStackUrl,
                image: DEFAULT_OG_IMAGE,
                imageAlt: 'WatchersHive Ranked Stack',
                ogType: 'website',
                noindex: true,
                keywords: 'WatchersHive rankings, movie tier list',
                iosAppArgument: privateStackUrl,
                headline: 'WatchersHive Ranked Stack',
                bodySummary: 'View curated film and series rankings on WatchersHive.',
                jsonLd: { '@context': 'https://schema.org', '@graph': buildBaseWebGraph() },
            } satisfies SeoMetadataPayload);
            return;
        }

        // 4. Shared Year-End Review: /watch-hive/year-review/:year/:username
        const reviewMatch = normalizedPath.match(/^\/watch-hive\/year-review\/(\d{4})\/([^/]+)$/i);
        if (reviewMatch) {
            const year = reviewMatch[1];
            const identifier = decodeURIComponent(reviewMatch[2]);
            const [user] = await db
                .select({
                    username: users.username,
                    displayName: users.displayName,
                    isPrivate: users.isPrivate,
                    privacyLevel: users.privacyLevel,
                })
                .from(users)
                .where(sql`LOWER(${users.username}) = LOWER(${identifier})`)
                .limit(1);

            const isPublic = Boolean(user && !user.isPrivate && user.privacyLevel === 'PUBLIC');
            const label = user ? user.displayName || `@${user.username}` : `@${identifier}`;
            const canonicalPath = `/watch-hive/year-review/${year}/${encodeURIComponent(user?.username || identifier)}`;
            const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`;

            res.json({
                title: `${label}'s ${year} Year in Cinema — WatchersHive`,
                description: `See ${label}'s top-rated movies, favorite genres, and top friend suggestions from ${year} on WatchersHive.`,
                canonicalPath,
                canonicalUrl,
                image: DEFAULT_OG_IMAGE,
                imageAlt: `${label}'s ${year} Year-End Review on WatchersHive`,
                ogType: 'article',
                noindex: !isPublic,
                keywords: `WatchersHive year review ${year}, cinema wrapped, top movies ${year}`,
                iosAppArgument: canonicalUrl,
                headline: `${label}'s ${year} Year-End Review`,
                bodySummary: `Top rated titles, favorite genres, and most impactful friend recommendations of ${year} on WatchersHive.`,
                jsonLd: { '@context': 'https://schema.org', '@graph': buildBaseWebGraph() },
            } satisfies SeoMetadataPayload);
            return;
        }

        // 5. Static and app shell routes
        res.json(resolveStaticRouteSeo(normalizedPath));
    } catch (error) {
        console.error('[SEO] Metadata resolution failed:', error);
        res.json(resolveStaticRouteSeo(normalizedPath));
    }
});

/**
 * GET /api/v1/seo/sitemap.xml
 * Generates a dynamic XML sitemap including static pages, public profiles,
 * public ranking stacks, and trending TMDb movies & TV shows.
 */
router.get('/sitemap.xml', async (_req: Request, res: Response): Promise<void> => {
    const today = new Date().toISOString().split('T')[0];
    const entries: SitemapUrlEntry[] = [
        { loc: `${SITE_ORIGIN}/`, lastmod: today, changefreq: 'daily', priority: '1.0' },
        { loc: `${SITE_ORIGIN}/watch-hive`, lastmod: today, changefreq: 'daily', priority: '0.9' },
        { loc: `${SITE_ORIGIN}/watch-hive/support`, lastmod: today, changefreq: 'monthly', priority: '0.7' },
        { loc: `${SITE_ORIGIN}/watch-hive/privacy`, lastmod: today, changefreq: 'monthly', priority: '0.5' },
        { loc: `${SITE_ORIGIN}/watch-hive/terms`, lastmod: today, changefreq: 'monthly', priority: '0.5' },
        { loc: `${SITE_ORIGIN}/watch-hive/signup`, lastmod: today, changefreq: 'monthly', priority: '0.8' },
        { loc: `${SITE_ORIGIN}/watch-hive/login`, lastmod: today, changefreq: 'monthly', priority: '0.6' },
    ];

    try {
        const [publicUsers, publicStacks, trendingMovies, trendingTv] = await Promise.all([
            db
                .select({ username: users.username, updatedAt: users.updatedAt })
                .from(users)
                .where(and(eq(users.isPrivate, false), eq(users.privacyLevel, 'PUBLIC')))
                .orderBy(desc(users.xp), desc(users.updatedAt))
                .limit(300)
                .catch(() => []),
            db
                .select({ id: lists.id, updatedAt: lists.updatedAt })
                .from(lists)
                .innerJoin(users, eq(lists.userId, users.id))
                .where(
                    and(
                        eq(lists.isPublic, true),
                        eq(lists.type, 'RANKING_STACK'),
                        eq(users.isPrivate, false),
                        eq(users.privacyLevel, 'PUBLIC'),
                        eq(users.showRankings, true)
                    )
                )
                .orderBy(desc(lists.updatedAt))
                .limit(300)
                .catch(() => []),
            tmdbService.getTrending('movie', 'week').catch(() => ({ results: [] })),
            tmdbService.getTrending('tv', 'week').catch(() => ({ results: [] })),
        ]);

        const seen = new Set(entries.map((e) => e.loc));
        const pushUnique = (entry: SitemapUrlEntry) => {
            if (!seen.has(entry.loc)) {
                seen.add(entry.loc);
                entries.push(entry);
            }
        };

        for (const u of publicUsers) {
            if (!u.username) continue;
            pushUnique({
                loc: `${SITE_ORIGIN}/watch-hive/profile/${encodeURIComponent(u.username)}`,
                lastmod: toIsoDate(u.updatedAt) || today,
                changefreq: 'weekly',
                priority: '0.7',
            });
        }

        for (const stack of publicStacks) {
            pushUnique({
                loc: `${SITE_ORIGIN}/watch-hive/rankings/${stack.id}`,
                lastmod: toIsoDate(stack.updatedAt) || today,
                changefreq: 'weekly',
                priority: '0.75',
            });
        }

        for (const m of (trendingMovies.results || []).slice(0, 25)) {
            if (!m?.id) continue;
            pushUnique({
                loc: `${SITE_ORIGIN}/watch-hive/details/movie/${m.id}`,
                lastmod: today,
                changefreq: 'daily',
                priority: '0.8',
            });
        }

        for (const tv of (trendingTv.results || []).slice(0, 25)) {
            if (!tv?.id) continue;
            pushUnique({
                loc: `${SITE_ORIGIN}/watch-hive/details/tv/${tv.id}`,
                lastmod: today,
                changefreq: 'daily',
                priority: '0.8',
            });
        }
    } catch (error) {
        console.warn('[SEO] Partial dynamic sitemap fallback:', error);
    }

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400');
    res.status(200).send(buildSitemapXml(entries));
});

export default router;
