import { Router, Request, Response } from 'express';
import { authMiddleware } from '../middleware/auth.middleware.js';
import { db } from '../db/index.js';
import { users, suggestions, follows, entries, lists, listItems } from '../db/schema.js';
import { eq, and, or, desc, inArray } from 'drizzle-orm';
import notificationService from '../services/notification.service.js';
import { formatUserWithAvatar } from '../utils/avatar.util.js';
import { buildSuggestorsAggregate, formatAndSortSuggestors } from '../utils/suggestors.util.js';
import { smartSuggestService } from '../services/smart-suggest.service.js';

const router = Router();

/**
 * @openapi
 * /api/v1/suggestions:
 *   post:
 *     tags: [Suggestions]
 *     summary: Suggest a movie to another user
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [toUserId, tmdbId, title]
 *             properties:
 *               toUserId:
 *                 type: string
 *               tmdbId:
 *                 type: integer
 *               mediaType:
 *                 type: string
 *               title:
 *                 type: string
 *               message:
 *                 type: string
 *     responses:
 *       201:
 *         description: Suggestion sent
 */
router.post('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { toUserId, toUserIds, tmdbId, mediaType = 'movie', title, message } = req.body;
        const fromUserId = req.user!.userId;

        // Parse target user IDs (support single toUserId or array toUserIds)
        let targetIds: string[] = [];
        if (Array.isArray(toUserIds) && toUserIds.length > 0) {
            targetIds = toUserIds.filter((id: any) => typeof id === 'string');
        } else if (typeof toUserId === 'string' && toUserId.trim()) {
            targetIds = [toUserId.trim()];
        }

        // Deduplicate and filter out self
        targetIds = Array.from(new Set(targetIds)).filter(id => id !== fromUserId);

        if (targetIds.length === 0) {
            res.status(400).json({ error: 'Please select at least one valid recipient' });
            return;
        }

        const [actor] = await db
            .select({ displayName: users.displayName, username: users.username, profilePictureUrl: users.profilePictureUrl })
            .from(users)
            .where(eq(users.id, fromUserId))
            .limit(1);

        const actorName = actor?.displayName || actor?.username || 'Someone';
        const actorAvatar = actor?.profilePictureUrl || null;

        const createdSuggestions: any[] = [];
        const errors: string[] = [];

        for (const recipientId of targetIds) {
            try {
                // Validate that there is a follow connection (either current user follows recipient OR recipient follows current user)
                const [followConnection] = await db
                    .select()
                    .from(follows)
                    .where(
                        or(
                            and(eq(follows.followerId, fromUserId), eq(follows.followingId, recipientId)),
                            and(eq(follows.followerId, recipientId), eq(follows.followingId, fromUserId))
                        )
                    )
                    .limit(1);

                if (!followConnection) {
                    errors.push(`You must be connected with user ${recipientId} to send suggestions`);
                    continue;
                }

                const [suggestion] = await db
                    .insert(suggestions)
                    .values({
                        fromUserId,
                        toUserId: recipientId,
                        tmdbId,
                        mediaType,
                        message: message?.trim() || null,
                    })
                    .returning();

                // Trigger real-time SSE + Web Push Notification
                const normalizedMediaType = String(mediaType || 'movie').toLowerCase().includes('tv') ? 'tv' : 'movie';
                await notificationService.createNotification(recipientId, 'SUGGESTION', {
                    actorId: fromUserId,
                    actorName,
                    actorAvatar,
                    tmdbId: Number(tmdbId),
                    mediaType: normalizedMediaType,
                    type: normalizedMediaType === 'tv' ? 'TV_SHOW' : 'MOVIE',
                    title,
                    entryTitle: title,
                    message: message?.trim() || null
                });

                createdSuggestions.push(suggestion);
            } catch (err: any) {
                console.error(`Failed to send suggestion to ${recipientId}:`, err);
            }
        }

        if (createdSuggestions.length === 0) {
            res.status(403).json({ error: errors[0] || 'Could not send suggestions to selected users' });
            return;
        }

        res.status(201).json({
            message: `Suggestion sent to ${createdSuggestions.length} user(s)`,
            count: createdSuggestions.length,
            suggestions: createdSuggestions,
            ...createdSuggestions[0]
        });
    } catch (error) {
        console.error('Error sending suggestions:', error);
        res.status(500).json({ error: 'Failed to send suggestions' });
    }
});

/**
 * @openapi
 * /api/v1/suggestions/me:
 *   get:
 *     tags: [Suggestions]
 *     summary: Get suggestions sent to the current user
 */
router.get(['/', '/me'], authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;

        const results = await db
            .select({
                suggestion: suggestions,
                fromUser: {
                    id: users.id,
                    username: users.username,
                    displayName: users.displayName,
                    profilePictureUrl: users.profilePictureUrl
                }
            })
            .from(suggestions)
            .innerJoin(users, eq(suggestions.fromUserId, users.id))
            .where(eq(suggestions.toUserId, userId))
            .orderBy(desc(suggestions.createdAt));

        // Group by tmdbId
        const grouped = results.reduce((acc: any, item) => {
            const key = `${item.suggestion.mediaType}-${item.suggestion.tmdbId}`;
            if (!acc[key]) {
                acc[key] = {
                    tmdbId: item.suggestion.tmdbId,
                    mediaType: item.suggestion.mediaType,
                    suggestions: [],
                    suggestors: []
                };
            }
            acc[key].suggestions.push(item.suggestion);
            acc[key].suggestors.push(formatUserWithAvatar(item.fromUser));
            return acc;
        }, {});

        res.json(Object.values(grouped));
    } catch (error) {
        console.error('Error fetching suggestions:', error);
        res.status(500).json({ error: 'Failed to fetch suggestions' });
    }
});

/**
 * @openapi
 * /api/v1/suggestions/sent:
 *   get:
 *     tags: [Suggestions]
 *     summary: Get suggestions sent by the current user (suggested items)
 */
router.get('/sent', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;

        const results = await db
            .select({
                suggestion: suggestions,
                toUser: {
                    id: users.id,
                    username: users.username,
                    displayName: users.displayName,
                    profilePictureUrl: users.profilePictureUrl
                }
            })
            .from(suggestions)
            .innerJoin(users, eq(suggestions.toUserId, users.id))
            .where(eq(suggestions.fromUserId, userId))
            .orderBy(desc(suggestions.createdAt));

        // Group by tmdbId
        const grouped = results.reduce((acc: any, item) => {
            const key = `${item.suggestion.mediaType}-${item.suggestion.tmdbId}`;
            if (!acc[key]) {
                acc[key] = {
                    tmdbId: item.suggestion.tmdbId,
                    mediaType: item.suggestion.mediaType,
                    suggestions: [],
                    suggestors: [],
                    recipients: []
                };
            }
            const formattedRecipient = formatUserWithAvatar(item.toUser);
            acc[key].suggestions.push({
                ...item.suggestion,
                recipient: formattedRecipient
            });
            if (formattedRecipient && !acc[key].recipients.some((r: any) => r.id === formattedRecipient.id)) {
                acc[key].recipients.push(formattedRecipient);
            }
            return acc;
        }, {});

        res.json(Object.values(grouped));
    } catch (error) {
        console.error('Error fetching sent suggestions:', error);
        res.status(500).json({ error: 'Failed to fetch sent suggestions' });
    }
});

/**
 * @openapi
 * /api/v1/suggestions/smart-suggest:
 *   get:
 *     tags: [Suggestions]
 *     summary: Get personalized SmartSuggest recommendations balancing social influence, consensus, and personal taste
 *     parameters:
 *       - in: query
 *         name: mode
 *         schema:
 *           type: string
 *           enum: [social, watchlist, explore, critic]
 *           default: social
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 10
 *       - in: query
 *         name: excludeIds
 *         schema:
 *           type: string
 *       - in: query
 *         name: seed
 *         schema:
 *           type: integer
 */
router.get('/smart-suggest', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;
        const rawMode = String(req.query.mode || 'social');
        const mode = (rawMode === 'watchlist' || rawMode === 'critic' || rawMode === 'explore')
            ? rawMode
            : 'social';
        const limit = Math.min(25, Math.max(10, parseInt(req.query.limit as string) || 10));

        const excludeIds = typeof req.query.excludeIds === 'string' && req.query.excludeIds.trim()
            ? req.query.excludeIds
                .split(',')
                .map((id) => Number(id.trim()))
                .filter((id) => Number.isFinite(id) && id > 0)
            : undefined;

        const seed = req.query.seed !== undefined && req.query.seed !== ''
            ? parseInt(String(req.query.seed), 10)
            : undefined;

        const languages = typeof req.query.languages === 'string' && req.query.languages.trim()
            ? req.query.languages.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;

        const genres = typeof req.query.genres === 'string' && req.query.genres.trim()
            ? req.query.genres.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;

        const result = await smartSuggestService.getSmartSuggestions(userId, {
            mode,
            limit,
            excludeIds,
            seed: Number.isFinite(seed) ? seed : undefined,
            languages,
            genres,
        });
        res.json(result);
    } catch (error) {
        console.error('[Suggestions] Error getting smart suggestions:', error);
        res.status(500).json({ error: 'Failed to generate smart suggestions' });
    }
});

/**
 * @openapi
 * /api/v1/suggestions/suggestors:
 *   get:
 *     tags: [Suggestions]
 *     summary: Get all users who have suggested titles to the current user across Entries, Watchlist, and Suggestions
 */
router.get('/suggestors', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.userId;

        const [userEntries, userWatchlistItems, receivedSuggestions, followRelations] = await Promise.all([
            db
                .select({
                    tmdbId: entries.tmdbId,
                    isWatching: entries.isWatching,
                    suggestedByUserId: entries.suggestedByUserId,
                })
                .from(entries)
                .where(eq(entries.userId, userId)),
            db
                .select({
                    tmdbId: listItems.tmdbId,
                    suggestedByUserId: listItems.suggestedByUserId,
                })
                .from(listItems)
                .innerJoin(lists, eq(listItems.listId, lists.id))
                .where(and(eq(lists.userId, userId), or(eq(lists.type, 'WATCHLIST'), eq(lists.name, 'Watchlist')))),
            db
                .select({
                    fromUserId: suggestions.fromUserId,
                    tmdbId: suggestions.tmdbId,
                })
                .from(suggestions)
                .where(eq(suggestions.toUserId, userId)),
            db
                .select({
                    followerId: follows.followerId,
                    followingId: follows.followingId,
                })
                .from(follows)
                .where(or(eq(follows.followerId, userId), eq(follows.followingId, userId))),
        ]);

        const aggregate = buildSuggestorsAggregate({
            userId,
            userEntries,
            userWatchlistItems,
            receivedSuggestions,
            followRelations,
        });

        if (aggregate.candidateIds.length === 0) {
            res.json({ suggestors: [] });
            return;
        }

        const suggestorUsers = await db
            .select({
                id: users.id,
                username: users.username,
                displayName: users.displayName,
                profilePictureUrl: users.profilePictureUrl,
            })
            .from(users)
            .where(inArray(users.id, aggregate.candidateIds));

        const suggestors = formatAndSortSuggestors(
            suggestorUsers,
            aggregate,
            formatUserWithAvatar
        );

        res.json({ suggestors });
    } catch (error) {
        console.error('Error fetching suggestors:', error);
        res.status(500).json({ error: 'Failed to fetch suggestors' });
    }
});

/**
 * @openapi
 * /api/v1/suggestions/{id}:
 *   delete:
 *     tags: [Suggestions]
 */
router.delete('/:id', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
        const { id } = req.params;
        const userId = req.user!.userId;

        const [suggestion] = await db
            .select()
            .from(suggestions)
            .where(eq(suggestions.id, id))
            .limit(1);

        if (!suggestion) {
            res.status(404).json({ error: 'Suggestion not found' });
            return;
        }

        if (suggestion.toUserId !== userId && suggestion.fromUserId !== userId) {
            res.status(403).json({ error: 'Unauthorized' });
            return;
        }

        await db.delete(suggestions).where(eq(suggestions.id, id));
        res.json({ message: 'Suggestion removed' });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete suggestion' });
    }
});

export default router;
