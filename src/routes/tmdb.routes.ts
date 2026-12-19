import { Router, Request, Response } from 'express';
import tmdbService from '../services/tmdb.service.js';
import { optionalAuthMiddleware } from '../middleware/auth.middleware.js';

const router = Router();

/**
 * Cache-Control middleware for downstream proxies, CDNs, and client apps
 */
const cacheHeader = (maxAgeSeconds: number, swrSeconds?: number) => {
    return (_req: Request, res: Response, next: () => void) => {
        if (swrSeconds) {
            res.setHeader('Cache-Control', `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}, stale-while-revalidate=${swrSeconds}`);
        } else {
            res.setHeader('Cache-Control', `public, max-age=${maxAgeSeconds}, s-maxage=${maxAgeSeconds}`);
        }
        next();
    };
};

/**
 * @openapi
 * tags:
 *   name: TMDb
 *   description: Movie and TV show data from The Movie Database
 */

/**
 * @openapi
 * /api/v1/tmdb/search/movie:
 *   get:
 *     tags: [TMDb]
 *     summary: Search for movies
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: query
 *         schema:
 *           type: string
 *         required: true
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Search results
 *       401:
 *         description: Unauthorized
 */
router.get('/search/movie', optionalAuthMiddleware, cacheHeader(900, 300), async (req: Request, res: Response): Promise<void> => {
    try {
        const { query, page } = req.query;

        if (!query || typeof query !== 'string') {
            res.status(400).json({ error: 'Query parameter is required' });
            return;
        }

        const pageNum = page ? parseInt(page as string, 10) : 1;
        const results = await tmdbService.searchMovies(query, pageNum);

        res.json(results);
    } catch (error) {
        console.error('Error searching movies:', error);
        res.status(500).json({ error: 'Failed to search movies' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/search/tv:
 *   get:
 *     tags: [TMDb]
 *     summary: Search for TV shows
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: query
 *         schema:
 *           type: string
 *         required: true
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Search results
 */
router.get('/search/tv', optionalAuthMiddleware, cacheHeader(900, 300), async (req: Request, res: Response): Promise<void> => {
    try {
        const { query, page } = req.query;

        if (!query || typeof query !== 'string') {
            res.status(400).json({ error: 'Query parameter is required' });
            return;
        }

        const pageNum = page ? parseInt(page as string, 10) : 1;
        const results = await tmdbService.searchTVShows(query, pageNum);

        res.json(results);
    } catch (error) {
        console.error('Error searching TV shows:', error);
        res.status(500).json({ error: 'Failed to search TV shows' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/search/multi:
 *   get:
 *     tags: [TMDb]
 *     summary: Search for both movies and TV shows
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: query
 *         schema:
 *           type: string
 *         required: true
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Search results
 */
router.get('/search/multi', optionalAuthMiddleware, cacheHeader(900, 300), async (req: Request, res: Response): Promise<void> => {
    try {
        const { query, page } = req.query;

        if (!query || typeof query !== 'string') {
            res.status(400).json({ error: 'Query parameter is required' });
            return;
        }

        const pageNum = page ? parseInt(page as string, 10) : 1;
        const results = await tmdbService.searchMulti(query, pageNum);

        res.json(results);
    } catch (error) {
        console.error('Error searching:', error);
        res.status(500).json({ error: 'Failed to search' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/discover:
 *   get:
 *     tags: [TMDb]
 *     summary: Deep Discover media with rich filters (year, genre, sort, type)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: mediaType
 *         schema:
 *           type: string
 *       - in: query
 *         name: year
 *         schema:
 *           type: integer
 *       - in: query
 *         name: genreId
 *         schema:
 *           type: integer
 *       - in: query
 *         name: sortBy
 *         schema:
 *           type: string
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: query
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Discovered media results
 */
router.get('/discover', optionalAuthMiddleware, cacheHeader(1800, 600), async (req: Request, res: Response): Promise<void> => {
    try {
        const { mediaType, year, genreId, sortBy, page, query } = req.query;
        const pageNum = page ? parseInt(page as string, 10) : 1;
        const yearNum = year ? parseInt(year as string, 10) : undefined;
        const genreIdNum = genreId ? parseInt(genreId as string, 10) : undefined;

        const results = await tmdbService.discoverMedia({
            mediaType: (mediaType as any) || 'movie',
            year: yearNum,
            genreId: genreIdNum,
            sortBy: (sortBy as string) || 'popularity.desc',
            page: pageNum,
            query: typeof query === 'string' ? query : undefined,
        });

        res.json(results);
    } catch (error) {
        console.error('Error in deep discover:', error);
        res.status(500).json({ error: 'Failed to discover media' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/movie/{id}:
 *   get:
 *     tags: [TMDb]
 *     summary: Get movie details by TMDb ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Movie details
 *       404:
 *         description: Movie not found
 */
router.get('/movie/:id', optionalAuthMiddleware, cacheHeader(86400, 43200), async (req: Request, res: Response): Promise<void> => {
    try {
        const { id } = req.params;
        const movieId = parseInt(id, 10);

        if (isNaN(movieId)) {
            res.status(400).json({ error: 'Invalid movie ID' });
            return;
        }

        const movie = await tmdbService.getMovieDetails(movieId);
        if (!movie) {
            res.status(404).json({ error: 'Movie not found on TMDb' });
            return;
        }
        res.json(movie);
    } catch (error) {
        console.error('Error getting movie details:', error);
        res.status(500).json({ error: 'Failed to get movie details' });
    }
});

router.get('/movie/:id/recommendations', optionalAuthMiddleware, cacheHeader(21600, 7200), async (req: Request, res: Response): Promise<void> => {
    try {
        const { id } = req.params;
        const movieId = parseInt(id, 10);
        const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;

        if (isNaN(movieId)) {
            res.status(400).json({ error: 'Invalid movie ID' });
            return;
        }

        const recommendations = await tmdbService.getMovieRecommendations(movieId, page);
        res.json(recommendations);
    } catch (error) {
        console.error('Error getting movie recommendations:', error);
        res.status(500).json({ error: 'Failed to get movie recommendations' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/tv/{id}:
 *   get:
 *     tags: [TMDb]
 *     summary: Get TV show details by TMDb ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: TV show details
 */
router.get('/tv/:id', optionalAuthMiddleware, cacheHeader(86400, 43200), async (req: Request, res: Response): Promise<void> => {
    try {
        const { id } = req.params;
        const tvId = parseInt(id, 10);

        if (isNaN(tvId)) {
            res.status(400).json({ error: 'Invalid TV show ID' });
            return;
        }

        const tvShow = await tmdbService.getTVShowDetails(tvId);
        if (!tvShow) {
            res.status(404).json({ error: 'TV show not found on TMDb' });
            return;
        }
        res.json(tvShow);
    } catch (error) {
        console.error('Error getting TV show details:', error);
        res.status(500).json({ error: 'Failed to get TV show details' });
    }
});

router.get('/tv/:id/recommendations', optionalAuthMiddleware, cacheHeader(21600, 7200), async (req: Request, res: Response): Promise<void> => {
    try {
        const { id } = req.params;
        const tvId = parseInt(id, 10);
        const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;

        if (isNaN(tvId)) {
            res.status(400).json({ error: 'Invalid TV show ID' });
            return;
        }

        const recommendations = await tmdbService.getTVShowRecommendations(tvId, page);
        res.json(recommendations);
    } catch (error) {
        console.error('Error getting TV show recommendations:', error);
        res.status(500).json({ error: 'Failed to get TV show recommendations' });
    }
});

router.get('/tv/:id/season/:seasonNumber', optionalAuthMiddleware, cacheHeader(604800, 86400), async (req: Request, res: Response): Promise<void> => {
    try {
        const { id, seasonNumber } = req.params;
        const tvId = parseInt(id, 10);
        const sNum = parseInt(seasonNumber, 10);

        if (isNaN(tvId) || isNaN(sNum)) {
            res.status(400).json({ error: 'Invalid TV ID or Season Number' });
            return;
        }

        const seasonDetails = await tmdbService.getTVSeasonDetails(tvId, sNum);
        if (!seasonDetails) {
            res.status(404).json({ error: 'Season not found on TMDb' });
            return;
        }
        res.json(seasonDetails);
    } catch (error) {
        console.error('Error getting TV season details:', error);
        res.status(500).json({ error: 'Failed to get TV season details' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/popular/movies:
 *   get:
 *     tags: [TMDb]
 *     summary: Get popular movies
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Popular movies list
 */
router.get(['/popular', '/popular/movies'], optionalAuthMiddleware, cacheHeader(7200, 3600), async (req: Request, res: Response): Promise<void> => {
    try {
        const { page } = req.query;
        const pageNum = page ? parseInt(page as string, 10) : 1;
        const results = await tmdbService.getPopularMovies(pageNum);

        res.json(results);
    } catch (error) {
        console.error('Error getting popular movies:', error);
        res.status(500).json({ error: 'Failed to get popular movies' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/popular/tv:
 *   get:
 *     tags: [TMDb]
 *     summary: Get popular TV shows
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: Popular TV shows list
 */
router.get('/popular/tv', optionalAuthMiddleware, cacheHeader(7200, 3600), async (req: Request, res: Response): Promise<void> => {
    try {
        const { page } = req.query;
        const pageNum = page ? parseInt(page as string, 10) : 1;
        const results = await tmdbService.getPopularTVShows(pageNum);

        res.json(results);
    } catch (error) {
        console.error('Error getting popular TV shows:', error);
        res.status(500).json({ error: 'Failed to get popular TV shows' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/trending:
 *   get:
 *     tags: [TMDb]
 *     summary: Get trending movies/TV shows (defaults to all/week)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: mediaType
 *         schema:
 *           type: string
 *           enum: [movie, tv, all]
 *           default: all
 *       - in: query
 *         name: timeWindow
 *         schema:
 *           type: string
 *           enum: [day, week]
 *           default: week
 *     responses:
 *       200:
 *         description: Trending items list
 */
router.get('/trending', optionalAuthMiddleware, cacheHeader(3600, 1800), async (req: Request, res: Response): Promise<void> => {
    try {
        const mediaType = (req.query.mediaType as 'movie' | 'tv' | 'all') || 'all';
        const timeWindow = (req.query.timeWindow as 'day' | 'week') || 'week';
        const results = await tmdbService.getTrending(mediaType, timeWindow);
        res.json(results);
    } catch (error) {
        console.error('Error getting trending:', error);
        res.status(500).json({ error: 'Failed to get trending' });
    }
});

/**
 * @openapi
 * /api/v1/tmdb/trending/{mediaType}/{timeWindow}:
 *   get:
 *     tags: [TMDb]
 *     summary: Get trending movies/TV shows
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: mediaType
 *         required: true
 *         schema:
 *           type: string
 *           enum: [movie, tv, all]
 *       - in: path
 *         name: timeWindow
 *         required: true
 *         schema:
 *           type: string
 *           enum: [day, week]
 *     responses:
 *       200:
 *         description: Trending items list
 */

router.get('/trending/:mediaType/:timeWindow', optionalAuthMiddleware, cacheHeader(3600, 1800), async (req: Request, res: Response): Promise<void> => {
    try {
        const { mediaType, timeWindow } = req.params;

        if (!['movie', 'tv', 'all'].includes(mediaType)) {
            res.status(400).json({ error: 'Invalid media type. Must be movie, tv, or all' });
            return;
        }

        if (!['day', 'week'].includes(timeWindow)) {
            res.status(400).json({ error: 'Invalid time window. Must be day or week' });
            return;
        }

        const results = await tmdbService.getTrending(
            mediaType as 'movie' | 'tv' | 'all',
            timeWindow as 'day' | 'week'
        );

        res.json(results);
    } catch (error) {
        console.error('Error getting trending:', error);
        res.status(500).json({ error: 'Failed to get trending' });
    }
});

/**
 * Strictly scoped TMDb poster proxy with CORS headers so Web Canvas Story/Post image export
 * can render posters cleanly without browser canvas tainting.
 */
router.get('/poster-proxy', cacheHeader(86400, 3600), async (req: Request, res: Response): Promise<void> => {
    try {
        const rawPath = String(req.query.path || '').trim();
        const rawSize = String(req.query.size || 'w342').trim();

        const allowedSizes = new Set(['w92', 'w185', 'w342', 'w500', 'w780']);
        if (!allowedSizes.has(rawSize)) {
            res.status(400).json({ error: 'Invalid poster size' });
            return;
        }

        const normalizedPath = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
        if (!/^\/[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/i.test(normalizedPath)) {
            res.status(400).json({ error: 'Invalid poster path' });
            return;
        }

        const upstream = await fetch(`https://image.tmdb.org/t/p/${rawSize}${normalizedPath}`);
        if (!upstream.ok) {
            res.status(upstream.status).end();
            return;
        }

        const contentType = upstream.headers.get('content-type') || 'image/jpeg';
        const arrayBuf = await upstream.arrayBuffer();

        res.setHeader('Content-Type', contentType);
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.send(Buffer.from(arrayBuf));
    } catch (error) {
        console.error('Poster proxy error:', error);
        res.status(502).json({ error: 'Failed to load poster' });
    }
});

export default router;
