import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { authMiddleware, optionalAuthMiddleware } from '../middleware/auth.middleware.js';

import { db } from '../db/index.js';
import { users, follows, entries, lists, listItems, followRequests, blockedUsers, episodeWatches, comments, entryWatchBuddies } from '../db/schema.js';
import { eq, or, and, ilike, not, count, exists, desc, asc, inArray, sql } from 'drizzle-orm';
import { AppError } from '../middleware/error.middleware.js';
import { friendRecommendationService } from '../services/friend-recommendation.service.js';
import { getFullAuthUser } from '../services/auth.service.js';
import { invalidateUserCaches } from '../utils/cache.util.js';

import { S3Client, DeleteObjectCommand } from '@aws-sdk/client-s3';
import multerS3 from 'multer-s3';

const router = Router();

// Configure S3 client for Railway Buckets
const s3 = new S3Client({
    region: process.env.AWS_DEFAULT_REGION || 'us-east-1',
    endpoint: process.env.AWS_ENDPOINT_URL, // Railway provides this
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    },
    forcePathStyle: true, // Often required for S3-compatible providers
});

import { resolveAvatarUrl, formatUserWithAvatar } from '../utils/avatar.util.js';

// Helper to generate a permanent URL for an avatar
const getAvatarUrl = async (key: string | null): Promise<string | null> => {
    return resolveAvatarUrl(key);
};

// Configure multer for Railway Bucket uploads
const upload = multer({
    storage: multerS3({
        s3: s3,
        bucket: process.env.AWS_S3_BUCKET_NAME || 'watchhive-avatars',
        acl: 'private', // Railway buckets are private by default
        contentType: multerS3.AUTO_CONTENT_TYPE,
        key: (req, _file, cb) => {
            const userId = req.user?.userId || 'unknown';
            const mimeExtensionMap: Record<string, string> = {
                'image/jpeg': '.jpg',
                'image/png': '.png',
                'image/webp': '.webp',
                'image/gif': '.gif',
            };
            const ext = mimeExtensionMap[_file.mimetype] || '.jpg';
            const filename = `avatars/${userId}-${Date.now()}${ext}`;
            cb(null, filename);
        },
    }),
    limits: {
        fileSize: 5 * 1024 * 1024, // 5 MB
    },
    fileFilter: (_req, file, cb) => {
        const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
        if (allowedTypes.includes(file.mimetype)) {
            cb(null, true);
        } else {
            cb(new AppError('Only JPEG, PNG, WebP, and GIF images are allowed', 400) as any);
        }
    },
});


/**
 * @openapi
 * tags:
 *   name: User
 *   description: User profile and avatar management
 */

/**
 * @openapi
 * /api/v1/users/me:
 *   get:
 *     tags: [User]
 *     summary: Get current user profile
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current user profile details
 */
router.get('/me', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.userId;
        const user = await getFullAuthUser(userId);

        if (!user) {
            throw new AppError('User not found', 404);
        }

        res.json(user);
    } catch (error) {
        next(error);
    }
});


/**
 * @openapi
 * /api/v1/users/me:
 *   put:
 *     tags: [User]
 *     summary: Update current user profile
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               displayName:
 *                 type: string
 *               bio:
 *                 type: string
 *               location:
 *                 type: string
 *     responses:
 *       200:
 *         description: Profile updated
 */
router.put('/me', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.userId;
        const { displayName, bio, location, isPrivate, privacyLevel, showWatchEntries, showCurrentlyWatching, showWatchlist, showRankings, notifyFollowingActivity, preferences, hasCompletedOnboarding } = req.body;

        let mergedPreferences = preferences;
        if (preferences !== undefined && typeof preferences === 'object' && preferences !== null) {
            const [currentUserRow] = await db
                .select({ preferences: users.preferences })
                .from(users)
                .where(eq(users.id, userId))
                .limit(1);
            const existingPrefs = (currentUserRow?.preferences as Record<string, any>) || {};
            mergedPreferences = {
                ...existingPrefs,
                ...preferences,
                dismissedAnnouncements: {
                    ...(existingPrefs.dismissedAnnouncements || {}),
                    ...((preferences as Record<string, any>).dismissedAnnouncements || {}),
                },
            };
        }

        if (displayName !== undefined && String(displayName).trim().length > 50) {
            res.status(400).json({ error: 'Display name cannot exceed 50 characters' });
            return;
        }

        if (bio !== undefined && String(bio).length > 500) {
            res.status(400).json({ error: 'Bio cannot exceed 500 characters' });
            return;
        }

        if (location !== undefined && String(location).length > 100) {
            res.status(400).json({ error: 'Location cannot exceed 100 characters' });
            return;
        }

        const [user] = await db
            .update(users)
            .set({
                ...(displayName !== undefined && { displayName: String(displayName).trim() }),
                ...(bio !== undefined && { bio: String(bio).trim() }),
                ...(location !== undefined && { location: String(location).trim() }),
                ...(isPrivate !== undefined && { isPrivate }),
                ...(privacyLevel !== undefined && { privacyLevel }),
                ...(showWatchEntries !== undefined && { showWatchEntries }),
                ...(showCurrentlyWatching !== undefined && { showCurrentlyWatching }),
                ...(showWatchlist !== undefined && { showWatchlist }),
                ...(showRankings !== undefined && { showRankings }),
                ...(notifyFollowingActivity !== undefined && { notifyFollowingActivity }),
                ...(mergedPreferences !== undefined && { preferences: mergedPreferences }),
                ...(hasCompletedOnboarding !== undefined && { hasCompletedOnboarding: Boolean(hasCompletedOnboarding) }),
                updatedAt: new Date(),
            })
            .where(eq(users.id, userId))
            .returning({
                id: users.id,
                username: users.username,
                email: users.email,
                displayName: users.displayName,
                bio: users.bio,
                profilePictureUrl: users.profilePictureUrl,
                location: users.location,
                isPrivate: users.isPrivate,
                privacyLevel: users.privacyLevel,
                showWatchEntries: users.showWatchEntries,
                showCurrentlyWatching: users.showCurrentlyWatching,
                showWatchlist: users.showWatchlist,
                showRankings: users.showRankings,
                notifyFollowingActivity: users.notifyFollowingActivity,
                preferences: users.preferences,
                hasCompletedOnboarding: users.hasCompletedOnboarding,
                createdAt: users.createdAt,
                updatedAt: users.updatedAt,
            });

        if (user) {
            user.profilePictureUrl = await getAvatarUrl(user.profilePictureUrl);
        }

        invalidateUserCaches(userId);

        res.json(user);
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/me/preferences:
 *   put:
 *     tags: [User]
 *     summary: Update onboarding watch preferences (languages, genres, streaming platforms)
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               preferences:
 *                 type: object
 *               hasCompletedOnboarding:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Preferences updated
 */
router.put('/me/preferences', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.userId;
        const { preferences, hasCompletedOnboarding = true } = req.body;

        let mergedPreferences = preferences;
        if (preferences !== undefined && typeof preferences === 'object' && preferences !== null) {
            const [currentUserRow] = await db
                .select({ preferences: users.preferences })
                .from(users)
                .where(eq(users.id, userId))
                .limit(1);
            const existingPrefs = (currentUserRow?.preferences as Record<string, any>) || {};
            mergedPreferences = {
                ...existingPrefs,
                ...preferences,
                dismissedAnnouncements: {
                    ...(existingPrefs.dismissedAnnouncements || {}),
                    ...((preferences as Record<string, any>).dismissedAnnouncements || {}),
                },
            };
        }

        const [user] = await db
            .update(users)
            .set({
                ...(mergedPreferences !== undefined && { preferences: mergedPreferences }),
                hasCompletedOnboarding: Boolean(hasCompletedOnboarding),
                updatedAt: new Date(),
            })
            .where(eq(users.id, userId))
            .returning({
                id: users.id,
                username: users.username,
                preferences: users.preferences,
                hasCompletedOnboarding: users.hasCompletedOnboarding,
                updatedAt: users.updatedAt,
            });

        invalidateUserCaches(userId);

        res.json({
            success: true,
            user,
        });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/me/announcements/dismiss:
 *   post:
 *     tags: [User]
 *     summary: Persist dismissal of a one-time announcement banner across devices
 *     security:
 *       - bearerAuth: []
 */
router.post('/me/announcements/dismiss', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.userId;
        const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';

        if (!key || key.length > 80 || !/^[a-zA-Z0-9_-]+$/.test(key)) {
            res.status(400).json({ error: 'Valid announcement key is required' });
            return;
        }

        const [currentUserRow] = await db
            .select({ preferences: users.preferences })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);

        const existingPrefs = (currentUserRow?.preferences as Record<string, any>) || {};
        const updatedPrefs = {
            ...existingPrefs,
            dismissedAnnouncements: {
                ...(existingPrefs.dismissedAnnouncements || {}),
                [key]: true,
            },
        };

        const [user] = await db
            .update(users)
            .set({
                preferences: updatedPrefs,
                updatedAt: new Date(),
            })
            .where(eq(users.id, userId))
            .returning({
                id: users.id,
                preferences: users.preferences,
            });

        invalidateUserCaches(userId);

        res.json({
            success: true,
            preferences: user?.preferences ?? updatedPrefs,
        });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/me/avatar:
 *   post:
 *     tags: [User]
 *     summary: Upload profile picture
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               avatar:
 *                 type: string
 *                 format: binary
 *     responses:
 *       200:
 *         description: Avatar uploaded successfully
 */
router.post(
    '/me/avatar',
    authMiddleware,
    upload.single('avatar'),
    async (req: Request, res: Response, next: NextFunction) => {
        try {
            const userId = req.user!.userId;

            if (!req.file) {
                throw new AppError('No file uploaded', 400);
            }

            // Delete old avatar file if it exists
            const [currentUser] = await db
                .select({ profilePictureUrl: users.profilePictureUrl })
                .from(users)
                .where(eq(users.id, userId))
                .limit(1);

            if (currentUser?.profilePictureUrl && !currentUser.profilePictureUrl.startsWith('http')) {
                try {
                    await s3.send(new DeleteObjectCommand({
                        Bucket: process.env.AWS_S3_BUCKET_NAME || 'watchhive-avatars',
                        Key: currentUser.profilePictureUrl,
                    }));
                } catch (err: any) {
                    console.error('Error deleting old avatar from Bucket:', err);
                }
            }

            // Store the S3 Key in the database
            const profilePictureUrl = (req.file as any).key;

            if (!profilePictureUrl) {
                throw new AppError('File upload failed - storage key not generated', 500);
            }

            // Update user in database
            const [user] = await db
                .update(users)
                .set({ profilePictureUrl, updatedAt: new Date() })
                .where(eq(users.id, userId))
                .returning({
                    id: users.id,
                    username: users.username,
                    email: users.email,
                    displayName: users.displayName,
                    bio: users.bio,
                    profilePictureUrl: users.profilePictureUrl,
                    location: users.location,
                });

            if (user) {
                user.profilePictureUrl = await getAvatarUrl(user.profilePictureUrl);
            }

            res.json(user);
        } catch (error: any) {
            if (error.name === 'CredentialsProviderError' || error.message?.includes('credentials') || error.message?.includes('endpoint')) {
                console.error('CRITICAL: Railway Bucket credentials or endpoint missing.');
                return next(new AppError('Bucket storage not provisioned. Please contact support.', 500));
            }
            next(error);
        }
    }
);

/**
 * @openapi
 * /api/v1/users/me/avatar:
 *   delete:
 *     tags: [User]
 *     summary: Remove profile picture
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Avatar removed
 */
router.delete('/me/avatar', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.userId;

        // Get current avatar to delete file
        const [currentUser] = await db
            .select({ profilePictureUrl: users.profilePictureUrl })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);

        if (currentUser?.profilePictureUrl && !currentUser.profilePictureUrl.startsWith('http')) {
            try {
                await s3.send(new DeleteObjectCommand({
                    Bucket: process.env.AWS_S3_BUCKET_NAME || 'watchhive-avatars',
                    Key: currentUser.profilePictureUrl,
                }));
            } catch (err: any) {
                console.error('Error deleting avatar from Bucket:', err);
            }
        }

        // Clear profilePictureUrl in database
        const [user] = await db
            .update(users)
            .set({ profilePictureUrl: null, updatedAt: new Date() })
            .where(eq(users.id, userId))
            .returning({
                id: users.id,
                username: users.username,
                email: users.email,
                displayName: users.displayName,
                bio: users.bio,
                profilePictureUrl: users.profilePictureUrl,
                location: users.location,
            });

        res.json(user);
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/me:
 *   delete:
 *     tags: [User]
 *     summary: Permanently delete current user account (Apple App Store Guideline 5.1.1(v))
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Account successfully deleted
 *       401:
 *         description: Unauthorized
 */
router.delete('/me', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.userId;

        // 1. Fetch current user to clean up S3 avatar if present
        const [currentUser] = await db
            .select({ profilePictureUrl: users.profilePictureUrl })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);

        if (currentUser?.profilePictureUrl && !currentUser.profilePictureUrl.startsWith('http')) {
            try {
                await s3.send(new DeleteObjectCommand({
                    Bucket: process.env.AWS_S3_BUCKET_NAME || 'watchhive-avatars',
                    Key: currentUser.profilePictureUrl,
                }));
            } catch (err: any) {
                console.error('[User] Error deleting avatar during account deletion:', err);
            }
        }

        // 2. Delete user row from database (cascades to entries, lists, follows, likes, comments, tokens)
        await db.delete(users).where(eq(users.id, userId));

        // 3. Purge in-memory and Redis caches for this user
        invalidateUserCaches(userId);

        res.json({
            success: true,
            message: 'Your account and all associated data have been permanently deleted.',
        });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/me/export:
 *   get:
 *     tags: [User]
 *     summary: Export all personal user data (GDPR Article 20 - Data Portability)
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Full JSON archive of user account, entries, episode history, lists, and comments
 *       401:
 *         description: Unauthorized
 */
router.get('/me/export', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const userId = req.user!.userId;

        // Fetch user profile (excluding sensitive password hashes or token versions)
        const [userRecord] = await db
            .select({
                id: users.id,
                username: users.username,
                email: users.email,
                displayName: users.displayName,
                bio: users.bio,
                location: users.location,
                profilePictureUrl: users.profilePictureUrl,
                privacyLevel: users.privacyLevel,
                isPrivate: users.isPrivate,
                xp: users.xp,
                level: users.level,
                watchStreak: users.watchStreak,
                preferences: users.preferences,
                createdAt: users.createdAt,
            })
            .from(users)
            .where(eq(users.id, userId))
            .limit(1);

        if (!userRecord) {
            throw new AppError('User not found', 404);
        }

        // Fetch entries (movie/tv watches, ratings, reviews, rewatches)
        const userEntries = await db
            .select()
            .from(entries)
            .where(eq(entries.userId, userId))
            .orderBy(desc(entries.createdAt));

        // Fetch episode watches
        const userEpisodeWatches = await db
            .select()
            .from(episodeWatches)
            .where(eq(episodeWatches.userId, userId))
            .orderBy(desc(episodeWatches.watchedAt));

        // Fetch custom lists & items
        const userLists = await db
            .select()
            .from(lists)
            .where(eq(lists.userId, userId));

        // Fetch comments
        const userComments = await db
            .select()
            .from(comments)
            .where(eq(comments.userId, userId));

        const exportPayload = {
            exportMetadata: {
                appName: 'WatchersHive',
                exportDate: new Date().toISOString(),
                version: '1.0',
                legalBasis: 'GDPR Article 20 (Right to Data Portability) & CCPA Access Request',
                dataSubject: userRecord.email,
            },
            profile: userRecord,
            entriesCount: userEntries.length,
            entries: userEntries,
            episodeWatchesCount: userEpisodeWatches.length,
            episodeWatches: userEpisodeWatches,
            listsCount: userLists.length,
            lists: userLists,
            commentsCount: userComments.length,
            comments: userComments,
        };

        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', `attachment; filename="watchhive-data-export-${userRecord.username}-${Date.now()}.json"`);
        res.json(exportPayload);
    } catch (error) {
        next(error);
    }
});


/**
 * @openapi
 * /api/v1/users/taggable-friends:
 *   get:
 *     tags: [User]
 *     summary: Search or list taggable friends / watch buddies
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of taggable users with avatar and username
 */
router.get('/taggable-friends', authMiddleware, async (req: Request, res: Response, next: NextFunction): Promise<any> => {
    try {
        const currentUserId = req.user!.userId;
        const rawQuery = (req.query.q as string) || '';
        const query = rawQuery.trim().replace(/^@/, '');
        const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 15, 1), 50);

        // When query is empty: return top recent watch buddies + followed friends
        if (!query) {
            // 1. Recent watch buddies
            const recentBuddies = await db.select({
                buddyId: entryWatchBuddies.userId,
                cnt: count(),
            })
            .from(entryWatchBuddies)
            .innerJoin(entries, eq(entryWatchBuddies.entryId, entries.id))
            .where(eq(entries.userId, currentUserId))
            .groupBy(entryWatchBuddies.userId)
            .orderBy(desc(count()))
            .limit(limit);

            const recentBuddyIds = recentBuddies.map(b => b.buddyId);

            // 2. Followed users
            const followed = await db.select({
                followingId: follows.followingId,
            })
            .from(follows)
            .where(eq(follows.followerId, currentUserId))
            .limit(limit);

            const followedIds = followed.map(f => f.followingId);

            const candidateIds = Array.from(new Set([...recentBuddyIds, ...followedIds])).filter(id => id !== currentUserId);

            if (candidateIds.length === 0) {
                // If user has no recent buddies and follows no one yet,
                // suggest platform active users so the list is never empty
                const fallbackUsers = await db.select({
                    id: users.id,
                    username: users.username,
                    displayName: users.displayName,
                    profilePictureUrl: users.profilePictureUrl,
                })
                .from(users)
                .where(not(eq(users.id, currentUserId)))
                .limit(limit);

                const formattedFallback = fallbackUsers.map(u => formatUserWithAvatar(u));
                return res.json({ users: formattedFallback, data: formattedFallback });
            }

            const friendUsers = await db.select({
                id: users.id,
                username: users.username,
                displayName: users.displayName,
                profilePictureUrl: users.profilePictureUrl,
            })
            .from(users)
            .where(inArray(users.id, candidateIds))
            .limit(limit);

            friendUsers.sort((a, b) => {
                const idxA = candidateIds.indexOf(a.id);
                const idxB = candidateIds.indexOf(b.id);
                return idxA - idxB;
            });

            const formatted = friendUsers.map(u => formatUserWithAvatar(u));
            return res.json({ users: formatted, data: formatted });
        }

        // When query is provided: search matching users, prioritizing followed users
        const matchingUsers = await db.select({
            id: users.id,
            username: users.username,
            displayName: users.displayName,
            profilePictureUrl: users.profilePictureUrl,
        })
        .from(users)
        .where(
            and(
                or(
                    ilike(users.username, `%${query}%`),
                    ilike(users.displayName, `%${query}%`)
                ),
                not(eq(users.id, currentUserId))
            )
        )
        .orderBy(
            desc(
                exists(
                    db.select()
                        .from(follows)
                        .where(and(eq(follows.followerId, currentUserId), eq(follows.followingId, users.id)))
                )
            ),
            asc(users.username)
        )
        .limit(limit);

        const formatted = matchingUsers.map(u => formatUserWithAvatar(u));
        res.json({ users: formatted, data: formatted });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/search:
 *   get:
 *     tags: [User]
 *     summary: Search for users
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: q
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: List of matching users
 */
router.get('/search', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const rawQuery = (req.query.q as string) || '';
        const query = rawQuery.trim().replace(/^@/, '');
        const page = parseInt(req.query.page as string, 10) || 1;
        const limit = parseInt(req.query.limit as string, 10) || 20;

        if (!query || query.length === 0) {
            res.json({ users: [], pagination: { page, limit, total: 0, totalPages: 0 } });
            return;
        }

        const offset = (page - 1) * limit;
        const currentId = req.user!.userId;

        const whereClause = and(
            or(
                ilike(users.username, `%${query}%`),
                ilike(users.displayName, `%${query}%`)
            ),
            not(eq(users.id, currentId))
        );

        const [usersList, [{ total }]] = await Promise.all([
            db.select({
                id: users.id,
                username: users.username,
                displayName: users.displayName,
                profilePictureUrl: users.profilePictureUrl,
                bio: users.bio,
                isPrivate: users.isPrivate,
                privacyLevel: users.privacyLevel,
                isFollowing: exists(
                    db.select()
                        .from(follows)
                        .where(and(eq(follows.followerId, currentId), eq(follows.followingId, users.id)))
                ),
                isFollower: exists(
                    db.select()
                        .from(follows)
                        .where(and(eq(follows.followerId, users.id), eq(follows.followingId, currentId)))
                ),
                isRequested: exists(
                    db.select()
                        .from(followRequests)
                        .where(and(
                            eq(followRequests.senderId, currentId),
                            eq(followRequests.recipientId, users.id),
                            eq(followRequests.status, 'pending')
                        ))
                )
            })
                .from(users)
                .where(whereClause)
                .orderBy(
                    sql`
                        CASE
                            WHEN lower(${users.username}) = lower(${query}) THEN 1
                            WHEN lower(${users.displayName}) = lower(${query}) THEN 2
                            WHEN lower(${users.username}) LIKE lower(${query}) || '%' THEN 3
                            WHEN lower(${users.displayName}) LIKE lower(${query}) || '%' THEN 4
                            ELSE 5
                        END ASC,
                        ${users.xp} DESC
                    `
                )
                .limit(limit)
                .offset(offset),
            db.select({ total: count() }).from(users).where(whereClause)
        ]);

        res.json({
            users: await Promise.all(usersList.map(async (u) => ({
                ...u,
                profilePictureUrl: await getAvatarUrl(u.profilePictureUrl)
            }))),
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/suggested:
 *   get:
 *     tags: [User]
 *     summary: Get smart, relevant suggested users to follow
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *     responses:
 *       200:
 *         description: List of suggested users with relevance reasons
 */
router.get('/suggested', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const currentId = req.user!.userId;
        const limitParam = parseInt(req.query.limit as string, 10);
        const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 50) : 20;
        const refresh = req.query.refresh === 'true' || req.query.refresh === '1';
        const rawExclude = typeof req.query.excludeIds === 'string' ? req.query.excludeIds : '';
        const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const excludeIds = rawExclude
            .split(',')
            .map((id) => id.trim())
            .filter((id) => uuidRegex.test(id))
            .slice(0, 200);

        const suggestedUsers = await friendRecommendationService.getSuggestedUsers(currentId, {
            limit,
            refresh,
            excludeIds,
        });

        res.json({ users: suggestedUsers });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/me/blocks:
 *   get:
 *     tags: [User, Moderation]
 *     summary: Get list of blocked user IDs for current user
 *     security:
 *       - bearerAuth: []
 */
router.get('/me/blocks', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const blockerId = req.user!.userId;
        const rawBlocks = await db
            .select({
                blockedId: blockedUsers.blockedId,
                createdAt: blockedUsers.createdAt,
                username: users.username,
                displayName: users.displayName,
                profilePictureUrl: users.profilePictureUrl,
            })
            .from(blockedUsers)
            .leftJoin(users, eq(blockedUsers.blockedId, users.id))
            .where(eq(blockedUsers.blockerId, blockerId));

        const blocks = await Promise.all(
            rawBlocks.map(async b => ({
                blockedId: b.blockedId,
                createdAt: b.createdAt,
                user: {
                    id: b.blockedId,
                    username: b.username || 'user',
                    displayName: b.displayName || b.username || 'Watcher',
                    profilePictureUrl: await getAvatarUrl(b.profilePictureUrl),
                },
            }))
        );

        res.json({
            blockedUserIds: blocks.map(b => b.blockedId),
            blocks,
        });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/{id}:
 *   get:
 *     tags: [User]
 *     summary: Get specific user profile
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User profile details and stats
 *       404:
 *         description: User not found
 */
router.get('/:id', optionalAuthMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const targetIdentifier = req.params.id;
        const currentId = req.user?.userId;

        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetIdentifier);

        // Fetch user basic info by UUID or username
        const [user] = await db
            .select({
                id: users.id,
                username: users.username,
                displayName: users.displayName,
                bio: users.bio,
                profilePictureUrl: users.profilePictureUrl,
                location: users.location,
                isPrivate: users.isPrivate,
                privacyLevel: users.privacyLevel,
                showWatchEntries: users.showWatchEntries,
                showCurrentlyWatching: users.showCurrentlyWatching,
                showWatchlist: users.showWatchlist,
                showRankings: users.showRankings,
                xp: users.xp,
                level: users.level,
                badges: users.badges,
                watchStreak: users.watchStreak,
                lastWatchDate: users.lastWatchDate,
                preferences: users.preferences,
                hasCompletedOnboarding: users.hasCompletedOnboarding,
                createdAt: users.createdAt,
            })
            .from(users)
            .where(
                isUuid
                    ? or(eq(users.id, targetIdentifier), sql`LOWER(${users.username}) = ${targetIdentifier.toLowerCase()}`)
                    : sql`LOWER(${users.username}) = ${targetIdentifier.toLowerCase()}`
            )
            .limit(1);

        if (!user) {
            throw new AppError('User not found', 404);
        }

        const targetId = user.id;
        const isOwner = Boolean(currentId && targetId === currentId);

        let isFollowing = false;
        let isFollower = false;
        let isRequested = false;
        let isIncomingRequest = false;
        let incomingRequestId: string | null = null;

        if (currentId) {
            // Fetch follow status first to check permissions if needed
            const [followRows, followerRows, [followReq], [incomingReq]] = await Promise.all([
                db.select()
                    .from(follows)
                    .where(and(eq(follows.followerId, currentId), eq(follows.followingId, targetId)))
                    .limit(1),
                db.select()
                    .from(follows)
                    .where(and(eq(follows.followerId, targetId), eq(follows.followingId, currentId)))
                    .limit(1),
                db.select()
                    .from(followRequests)
                    .where(and(
                        eq(followRequests.senderId, currentId),
                        eq(followRequests.recipientId, targetId),
                        eq(followRequests.status, 'pending')
                    ))
                    .limit(1),
                db.select()
                    .from(followRequests)
                    .where(and(
                        eq(followRequests.senderId, targetId),
                        eq(followRequests.recipientId, currentId),
                        eq(followRequests.status, 'pending')
                    ))
                    .limit(1),
            ]);

            isFollowing = Array.isArray(followRows) && followRows.length > 0;
            isFollower = Array.isArray(followerRows) && followerRows.length > 0;
            isRequested = !!followReq;
            isIncomingRequest = !!incomingReq;
            incomingRequestId = incomingReq ? incomingReq.id : null;
        }

        // Privacy determination
        const isPrivateAccount = user.privacyLevel === 'FOLLOWERS_ONLY' || 
                                 user.privacyLevel === 'PRIVATE' || 
                                 user.isPrivate === true;
        
        let canViewStats = isOwner;
        if (!isOwner) {
            if (isRequested || user.privacyLevel === 'PRIVATE') {
                canViewStats = false;
            } else if (!isPrivateAccount) {
                canViewStats = true;
            } else if (isPrivateAccount && isFollowing) {
                canViewStats = true;
            }
        }

        if (!canViewStats) {
            // Return restricted profile info
            res.json({
                id: user.id,
                username: user.username,
                displayName: user.displayName,
                bio: user.bio,
                profilePictureUrl: await getAvatarUrl(user.profilePictureUrl),
                privacyLevel: user.privacyLevel,
                isPrivate: user.isPrivate,
                showWatchEntries: user.showWatchEntries,
                showCurrentlyWatching: user.showCurrentlyWatching,
                showWatchlist: user.showWatchlist,
                showRankings: user.showRankings,
                createdAt: user.createdAt,
                _count: {
                    followers: 0,
                    following: 0,
                    entries: 0,
                    watches: 0,
                    watching: 0,
                    watchlist: 0
                },
                isFollowing: isFollowing,
                isFollower: isFollower,
                isRequested: isRequested,
                isIncomingRequest: isIncomingRequest,
                incomingRequestId: incomingRequestId,
                isRestricted: true
            });
            return;
        }

        // Fetch stats in parallel for authorized users
        const [
            [{ followersCount }],
            [{ followingCount }],
            [{ entriesCount }],
            [{ watchingCount }],
            watchlist
        ] = await Promise.all([
            db.select({ followersCount: count() }).from(follows).where(eq(follows.followingId, targetId)),
            db.select({ followingCount: count() }).from(follows).where(eq(follows.followerId, targetId)),
            db.select({ entriesCount: count() }).from(entries).where(and(eq(entries.userId, targetId), eq(entries.isWatching, false))),
            db.select({ watchingCount: count() }).from(entries).where(and(eq(entries.userId, targetId), eq(entries.isWatching, true))),
            db.query.lists.findFirst({
                where: and(eq(lists.userId, targetId), eq(lists.name, 'Watchlist')),
                with: { items: true }
            })
        ]);

        const watchlistCount = Array.isArray(watchlist?.items) ? watchlist.items.length : 0;

        const todayStr = new Date().toISOString().slice(0, 10);
        const yesterdayStr = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
        const isStreakAlive = user.lastWatchDate === todayStr || user.lastWatchDate === yesterdayStr;
        const activeStreak = isStreakAlive ? (user.watchStreak || 0) : 0;

        res.json({
            ...user,
            watchStreak: activeStreak,
            profilePictureUrl: await getAvatarUrl(user.profilePictureUrl),
            _count: {
                followers: Number(followersCount) || 0,
                following: Number(followingCount) || 0,
                entries: Number(entriesCount) || 0,
                watches: Number(entriesCount) || 0,
                watching: Number(watchingCount) || 0,
                watchlist: watchlistCount
            },
            isFollowing: isFollowing,
            isFollower: isFollower,
            isRequested: isRequested,
            isIncomingRequest: isIncomingRequest,
            incomingRequestId: incomingRequestId,
        });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/{id}/watchlist:
 *   get:
 *     tags: [User]
 *     summary: Get a specific user's watchlist
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: User's watchlist with items
 */
router.get('/:id/watchlist', optionalAuthMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const targetIdentifier = req.params.id;
        const currentId = req.user?.userId;

        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetIdentifier);

        // Check privacy
        const [targetUser] = await db
            .select({ 
                id: users.id,
                isPrivate: users.isPrivate, 
                privacyLevel: users.privacyLevel,
                showWatchlist: users.showWatchlist 
            })
            .from(users)
            .where(
                isUuid
                    ? or(eq(users.id, targetIdentifier), sql`LOWER(${users.username}) = ${targetIdentifier.toLowerCase()}`)
                    : sql`LOWER(${users.username}) = ${targetIdentifier.toLowerCase()}`
            )
            .limit(1);

        if (!targetUser) {
            throw new AppError('User not found', 404);
        }

        const targetId = targetUser.id;

        // Only enforce privacy if it's NOT the user themselves
        if (!currentId || targetId !== currentId) {
            if (currentId) {
                // Check if there is a pending follow request
                const [pendingRequest] = await db
                    .select()
                    .from(followRequests)
                    .where(and(
                        eq(followRequests.senderId, currentId),
                        eq(followRequests.recipientId, targetId),
                        eq(followRequests.status, 'pending')
                    ))
                    .limit(1);

                if (pendingRequest) {
                    throw new AppError('Follow request is pending. Cannot view watchlist.', 403);
                }
            }

            // New Tiered Privacy Logic
            if (targetUser.privacyLevel === 'PRIVATE') {
                throw new AppError('This account is strictly private.', 403);
            }

            if (targetUser.privacyLevel === 'FOLLOWERS_ONLY' || targetUser.isPrivate) {
                if (!currentId) {
                    throw new AppError('This account is private. Sign in and follow to see their watchlist.', 403);
                }
                const [isFollowing] = await db
                    .select()
                    .from(follows)
                    .where(and(eq(follows.followerId, currentId), eq(follows.followingId, targetId)))
                    .limit(1);

                if (!isFollowing) {
                    throw new AppError('This account is private. Follow to see their watchlist.', 403);
                }
            }

            if (!targetUser.showWatchlist) {
                res.json({ items: [], message: 'User has hidden their watchlist.' });
                return;
            }
        }

        // Find the "Watchlist" list for this user
        const watchlist = await db.query.lists.findFirst({
            where: and(eq(lists.userId, targetId), eq(lists.name, 'Watchlist')),
            with: {
                items: {
                    orderBy: desc(listItems.addedAt),
                },
            },
        });

        res.json(watchlist || { items: [] });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/{id}/block:
 *   post:
 *     tags: [User, Moderation]
 *     summary: Block a user (Apple App Store Guideline 1.2)
 *     security:
 *       - bearerAuth: []
 */
router.post('/:id/block', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const blockerId = req.user!.userId;
        const targetUserId = req.params.id;

        if (blockerId === targetUserId) {
            throw new AppError('You cannot block yourself', 400);
        }

        // 1. Insert block record
        await db
            .insert(blockedUsers)
            .values({
                blockerId,
                blockedId: targetUserId,
            })
            .onConflictDoNothing();

        // 2. Automatically sever the blocked user from following blocker
        await db.delete(follows).where(
            and(eq(follows.followerId, targetUserId), eq(follows.followingId, blockerId))
        );

        friendRecommendationService.invalidateCache(blockerId);
        friendRecommendationService.invalidateCache(targetUserId);

        res.json({
            success: true,
            message: 'User blocked successfully. Their posts and comments will no longer appear.',
            blockedUserId: targetUserId,
        });
    } catch (error) {
        next(error);
    }
});

/**
 * @openapi
 * /api/v1/users/{id}/block:
 *   delete:
 *     tags: [User, Moderation]
 *     summary: Unblock a user
 *     security:
 *       - bearerAuth: []
 */
router.delete('/:id/block', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
    try {
        const blockerId = req.user!.userId;
        const targetUserId = req.params.id;

        await db.delete(blockedUsers).where(
            and(
                eq(blockedUsers.blockerId, blockerId),
                eq(blockedUsers.blockedId, targetUserId)
            )
        );

        // If refollow requested, ensure blocker follows target
        if (req.body?.refollow === true || req.query.refollow === 'true') {
            await db.insert(follows).values({
                followerId: blockerId,
                followingId: targetUserId,
            }).onConflictDoNothing();
        }

        friendRecommendationService.invalidateCache(blockerId);
        friendRecommendationService.invalidateCache(targetUserId);

        res.json({
            success: true,
            message: 'User unblocked successfully.',
            unblockedUserId: targetUserId,
        });
    } catch (error) {
        next(error);
    }
});

export default router;
