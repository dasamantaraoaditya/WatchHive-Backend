import { db } from '../db/index.js';
import { notifications, users } from '../db/schema.js';
import { eq, and, desc, count, inArray, sql } from 'drizzle-orm';
import sseManager from './sse.service.js';
import pushService from './push.service.js';

export interface YearReviewBroadcastOptions {
    year?: number;
    dryRun?: boolean;
    skipPush?: boolean;
    userIds?: string[];
    batchSize?: number;
}

export function buildYearReviewNotificationContent(year: number) {
    return {
        campaignKey: `year_review_${year}`,
        year,
        title: `Your ${year} Year-End Review is Ready!`,
        message: `Relive everything you watched in ${year} — your top genres, friends who influenced you, and favorite picks.`,
        directions: [
            'Tap here or open Profile → Show Your Year-End Review anytime.',
            'Swipe through your 5 personalized Rewind slides.',
            'Tap Share on Slide 5 (or any card) to post a Story/Post card or copy your shareable link.',
        ],
        url: `/watch-hive/year-review?year=${year}`,
    };
}

export const notificationService = {
    /**
     * Create a notification for a user.
     * After DB insert, pushes real-time via SSE and Web Push.
     */
    createNotification: async (
        userId: string,
        type: any,
        content: any
    ) => {
        try {
            // Don't notify yourself (system notifications without actorId are allowed)
            if (content?.actorId && content.actorId === userId) return null;

            const [newNotification] = await db.insert(notifications).values({
                userId,
                type,
                content,
            }).returning();

            // 1. Real-time SSE push (instant in-app delivery)
            sseManager.sendToUser(userId, 'notification', newNotification);

            // Also send updated unread count
            const unreadCount = await notificationService.getUnreadCount(userId);
            sseManager.sendToUser(userId, 'unread-count', { count: unreadCount });

            // 2. Web Push (native OS notification for background/closed app)
            // Fire and forget — don't block the response
            pushService.sendPushNotification(userId, type, content).catch((err) => {
                console.error('[Notification] Web push failed (non-blocking):', err);
            });

            return newNotification;
        } catch (error) {
            console.error('Error creating notification:', error);
            return null;
        }
    },

    /**
     * Get user notifications
     */
    getNotifications: async (userId: string, page = 1, limit = 20) => {
        const offset = (page - 1) * limit;
        return await db
            .select()
            .from(notifications)
            .where(eq(notifications.userId, userId))
            .orderBy(desc(notifications.createdAt))
            .limit(limit)
            .offset(offset);
    },

    /**
     * Mark notification as read
     */
    markAsRead: async (notificationId: string, userId: string) => {
        return await db
            .update(notifications)
            .set({ isRead: true })
            .where(and(eq(notifications.id, notificationId), eq(notifications.userId, userId)));
    },

    /**
     * Mark all notifications as read
     */
    markAllAsRead: async (userId: string) => {
        return await db
            .update(notifications)
            .set({ isRead: true })
            .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));
    },

    /**
     * Get unread count
     */
    getUnreadCount: async (userId: string) => {
        const [result] = await db
            .select({ value: count() })
            .from(notifications)
            .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));
        return result?.value || 0;
    },

    /**
     * Broadcast a one-time Year-End Review announcement notification to users who
     * have not yet received it for the given year. Safe & idempotent across retries.
     */
    broadcastYearReview: async (options: YearReviewBroadcastOptions = {}) => {
        const year = options.year || new Date().getUTCFullYear();
        const dryRun = Boolean(options.dryRun);
        const skipPush = Boolean(options.skipPush);
        const batchSize = Math.max(1, Math.min(options.batchSize || 50, 200));
        const content = buildYearReviewNotificationContent(year);
        const campaignKey = content.campaignKey;

        const notYetNotified = sql`NOT EXISTS (
            SELECT 1 FROM notifications n
            WHERE n.user_id = ${users.id}
              AND n.type = 'YEAR_REVIEW'
              AND n.content->>'campaignKey' = ${campaignKey}
        )`;

        const whereClause = options.userIds && options.userIds.length > 0
            ? and(inArray(users.id, options.userIds), notYetNotified)
            : notYetNotified;

        const targetUsers = await db
            .select({ id: users.id })
            .from(users)
            .where(whereClause);

        if (dryRun || targetUsers.length === 0) {
            return {
                year,
                campaignKey,
                dryRun,
                eligibleCount: targetUsers.length,
                insertedCount: 0,
                pushAttemptedCount: 0,
            };
        }

        let insertedCount = 0;
        let pushAttemptedCount = 0;

        for (let i = 0; i < targetUsers.length; i += batchSize) {
            const batch = targetUsers.slice(i, i + batchSize);
            const rowsToInsert = batch.map((u) => ({
                userId: u.id,
                type: 'YEAR_REVIEW' as const,
                content,
            }));

            const inserted = await db
                .insert(notifications)
                .values(rowsToInsert)
                .onConflictDoNothing()
                .returning();

            insertedCount += inserted.length;

            await Promise.allSettled(
                inserted.map(async (notif) => {
                    sseManager.sendToUser(notif.userId, 'notification', notif);
                    const unreadCount = await notificationService.getUnreadCount(notif.userId);
                    sseManager.sendToUser(notif.userId, 'unread-count', { count: unreadCount });

                    if (!skipPush) {
                        pushAttemptedCount += 1;
                        await pushService.sendPushNotification(notif.userId, 'YEAR_REVIEW', content);
                    }
                })
            );

            if (i + batchSize < targetUsers.length) {
                await new Promise((resolve) => setTimeout(resolve, 150));
            }
        }

        return {
            year,
            campaignKey,
            dryRun: false,
            eligibleCount: targetUsers.length,
            insertedCount,
            pushAttemptedCount,
        };
    }
};

export default notificationService;
