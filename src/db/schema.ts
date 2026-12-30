import {
    pgTable,
    uuid,
    text,
    varchar,
    boolean,
    timestamp,
    integer,
    decimal,
    jsonb,
    unique,
    index,
    pgEnum
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

// Enums
export const entryTypeEnum = pgEnum('EntryType', ['MOVIE', 'TV_SHOW', 'EPISODE']);
export const notificationTypeEnum = pgEnum('NotificationType', [
    'FOLLOW', 'FOLLOW_REQUEST', 'FOLLOW_ACCEPT', 'FOLLOW_REJECT', 'LIKE', 'COMMENT', 'REPLY', 'MENTION', 'SUGGESTION',
    'FRIEND_STARTED_WATCHING', 'FRIEND_LOGGED_WATCH', 'YEAR_REVIEW'
]);
export const listTypeEnum = pgEnum('ListType', ['WATCHLIST', 'RANKING_STACK', 'COLLECTION']);
export const privacyLevelEnum = pgEnum('PrivacyLevel', ['PUBLIC', 'FOLLOWERS_ONLY', 'PRIVATE']);

// Users Table
export const users = pgTable('users', {
    id: uuid('id').defaultRandom().primaryKey(),
    username: varchar('username', { length: 255 }).unique().notNull(),
    email: varchar('email', { length: 255 }).unique().notNull(),
    passwordHash: text('password_hash'),
    googleId: varchar('google_id', { length: 255 }).unique(),
    appleId: varchar('apple_id', { length: 255 }).unique(),
    displayName: varchar('display_name', { length: 255 }),
    bio: text('bio'),
    profilePictureUrl: text('profile_picture_url'),
    location: varchar('location', { length: 255 }),
    isPrivate: boolean('is_private').default(false).notNull(),
    privacyLevel: privacyLevelEnum('privacy_level').default('PUBLIC').notNull(),
    showWatchEntries: boolean('show_watch_entries').default(true).notNull(),
    showCurrentlyWatching: boolean('show_currently_watching').default(true).notNull(),
    showWatchlist: boolean('show_watchlist').default(true).notNull(),
    showRankings: boolean('show_rankings').default(true).notNull(),
    notifyFollowingActivity: boolean('notify_following_activity').default(true).notNull(),
    xp: integer('xp').default(0).notNull(),
    level: integer('level').default(1).notNull(),
    badges: jsonb('badges').default([]).notNull(),
    watchStreak: integer('watch_streak').default(0).notNull(),
    lastWatchDate: text('last_watch_date'),
    preferences: jsonb('preferences').default({}).notNull(),
    hasCompletedOnboarding: boolean('has_completed_onboarding').default(false).notNull(),
    tokenVersion: integer('token_version').default(1).notNull(),
    // Password reset fields — populated only during active reset request
    passwordResetToken: text('password_reset_token'),
    passwordResetExpiresAt: timestamp('password_reset_expires_at'),
    // Email verification fields
    isEmailVerified: boolean('is_email_verified').default(false).notNull(),
    emailVerificationToken: text('email_verification_token'),
    emailVerificationExpiresAt: timestamp('email_verification_expires_at'),
    // Account lockout fields (brute force protection)
    failedLoginAttempts: integer('failed_login_attempts').default(0).notNull(),
    lockoutUntil: timestamp('lockout_until'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
    emailLowerIndex: index('users_email_lower_idx').on(sql`LOWER(${table.email})`),
    usernameLowerIndex: index('users_username_lower_idx').on(sql`LOWER(${table.username})`),
    googleIdIndex: index('users_google_id_idx').on(table.googleId),
    xpIndex: index('users_xp_idx').on(table.xp),
}));

// Entries Table
export const entries = pgTable('entries', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    tmdbId: integer('tmdb_id').notNull(),
    title: text('title').notNull(),
    type: entryTypeEnum('type').notNull(),
    watchedAt: timestamp('watched_at'),
    rating: decimal('rating', { precision: 3, scale: 1 }),
    review: text('review'),
    tags: text('tags').array(),
    isRewatch: boolean('is_rewatch').default(false).notNull(),
    isWatching: boolean('is_watching').default(false).notNull(),
    startedAt: timestamp('started_at'),
    completedAt: timestamp('completed_at'),
    watchLocation: text('watch_location'),
    suggestedByUserId: uuid('suggested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    isImported: boolean('is_imported').default(false).notNull(),
    posterPath: text('poster_path'),
    backdropPath: text('backdrop_path'),
    postToFeed: boolean('post_to_feed').default(true).notNull(),
    currentSeason: integer('current_season'),
    seasons: integer('seasons').array(),
    currentEpisode: integer('current_episode'),
    totalEpisodesWatched: integer('total_episodes_watched').default(0).notNull(),
    totalEpisodesCount: integer('total_episodes_count'),
    progressSeconds: integer('progress_seconds'),
    totalRuntimeSeconds: integer('total_runtime_seconds'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    loggedAt: timestamp('logged_at').defaultNow().notNull(),
}, (table) => ({
    userIndex: index('entries_user_id_idx').on(table.userId),
    watchedAtIndex: index('entries_watched_at_idx').on(table.watchedAt),
    completedAtIndex: index('entries_completed_at_idx').on(table.completedAt),
    loggedAtIndex: index('entries_logged_at_idx').on(table.loggedAt),
    tmdbIndex: index('entries_tmdb_id_idx').on(table.tmdbId),
    suggestedByIndex: index('entries_suggested_by_user_id_idx').on(table.suggestedByUserId),
    createdAtIndex: index('entries_created_at_idx').on(table.createdAt),
    userCreatedIndex: index('entries_user_created_idx').on(table.userId, table.createdAt),
    userLoggedIndex: index('entries_user_logged_idx').on(table.userId, table.loggedAt),
    userTmdbIndex: index('entries_user_tmdb_idx').on(table.userId, table.tmdbId),
}));

// Follows Table
export const follows = pgTable('follows', {
    id: uuid('id').defaultRandom().primaryKey(),
    followerId: uuid('follower_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    followingId: uuid('following_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    uniqueFollow: unique().on(table.followerId, table.followingId),
    followerIndex: index('follows_follower_id_idx').on(table.followerId),
    followingIndex: index('follows_following_id_idx').on(table.followingId),
}));

// Follow Requests Table
export const followRequests = pgTable('follow_requests', {
    id: uuid('id').defaultRandom().primaryKey(),
    senderId: uuid('sender_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    recipientId: uuid('recipient_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    status: varchar('status', { length: 20 }).default('pending').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    uniqueRequest: unique().on(table.senderId, table.recipientId),
    senderIndex: index('follow_requests_sender_id_idx').on(table.senderId),
    recipientIndex: index('follow_requests_recipient_id_idx').on(table.recipientId),
}));

// Likes Table
export const likes = pgTable('likes', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    entryId: uuid('entry_id').references(() => entries.id, { onDelete: 'cascade' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    uniqueLike: unique().on(table.userId, table.entryId),
    userIndex: index('likes_user_id_idx').on(table.userId),
    entryIndex: index('likes_entry_id_idx').on(table.entryId),
}));

// Comments Table
export const comments = pgTable('comments', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    entryId: uuid('entry_id').references(() => entries.id, { onDelete: 'cascade' }).notNull(),
    parentCommentId: uuid('parent_comment_id'),
    content: text('content').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
    userIndex: index('comments_user_id_idx').on(table.userId),
    entryIndex: index('comments_entry_id_idx').on(table.entryId),
    parentIndex: index('comments_parent_comment_id_idx').on(table.parentCommentId),
}));

// Entry Watch Buddies (Tagged Co-Watchers) Table
export const entryWatchBuddies = pgTable('entry_watch_buddies', {
    id: uuid('id').defaultRandom().primaryKey(),
    entryId: uuid('entry_id').references(() => entries.id, { onDelete: 'cascade' }).notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    uniqueEntryUser: unique().on(table.entryId, table.userId),
    entryIndex: index('entry_watch_buddies_entry_id_idx').on(table.entryId),
    userIndex: index('entry_watch_buddies_user_id_idx').on(table.userId),
}));

// Lists Table
export const lists = pgTable('lists', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    description: text('description'),
    type: listTypeEnum('type').default('WATCHLIST').notNull(),
    isPublic: boolean('is_public').default(true).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
    userIndex: index('lists_user_id_idx').on(table.userId),
}));

// List Items Table
export const listItems = pgTable('list_items', {
    id: uuid('id').defaultRandom().primaryKey(),
    listId: uuid('list_id').references(() => lists.id, { onDelete: 'cascade' }).notNull(),
    tmdbId: integer('tmdb_id').notNull(),
    mediaType: varchar('media_type', { length: 20 }).default('movie').notNull(),
    orderIndex: integer('order_index').notNull(),
    suggestedByUserId: uuid('suggested_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    addedAt: timestamp('added_at').defaultNow().notNull(),
}, (table) => ({
    listIndex: index('list_items_list_id_idx').on(table.listId),
}));

// Notifications Table
export const notifications = pgTable('notifications', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    type: notificationTypeEnum('type').notNull(),
    content: jsonb('content').notNull(),
    isRead: boolean('is_read').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    userIndex: index('notifications_user_id_idx').on(table.userId),
    readIndex: index('notifications_is_read_idx').on(table.isRead),
}));

// Suggestions Table
export const suggestions = pgTable('suggestions', {
    id: uuid('id').defaultRandom().primaryKey(),
    fromUserId: uuid('from_user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    toUserId: uuid('to_user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    tmdbId: integer('tmdb_id').notNull(),
    mediaType: varchar('media_type', { length: 20 }).default('movie').notNull(),
    message: text('message'),
    status: varchar('status', { length: 20 }).default('pending').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    toUserIndex: index('suggestions_to_user_id_idx').on(table.toUserId),
    tmdbIndex: index('suggestions_tmdb_id_idx').on(table.tmdbId),
}));

// Push Subscriptions Table (Web Push)
export const pushSubscriptions = pgTable('push_subscriptions', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    endpoint: text('endpoint').notNull().unique(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    userIndex: index('push_subscriptions_user_id_idx').on(table.userId),
}));

// Device Tokens Table (Mobile Push via FCM)
export const deviceTokens = pgTable('device_tokens', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    token: text('token').notNull().unique(),
    platform: varchar('platform', { length: 20 }).default('android').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
    userIndex: index('device_tokens_user_id_idx').on(table.userId),
    tokenIndex: index('device_tokens_token_idx').on(table.token),
}));

// Reports Table (UGC Moderation - Apple Guideline 1.2)
export const reports = pgTable('reports', {
    id: uuid('id').defaultRandom().primaryKey(),
    reporterId: uuid('reporter_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    targetType: varchar('target_type', { length: 20 }).notNull(), // 'ENTRY', 'COMMENT', 'USER'
    targetId: varchar('target_id', { length: 255 }).notNull(),
    reason: varchar('reason', { length: 50 }).notNull(), // 'SPAM', 'HARASSMENT', 'INAPPROPRIATE', 'OFFENSIVE', 'OTHER'
    details: text('details'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
});

// Blocked Users Table (UGC Moderation - Apple Guideline 1.2)
export const blockedUsers = pgTable('blocked_users', {
    id: uuid('id').defaultRandom().primaryKey(),
    blockerId: uuid('blocker_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    blockedId: uuid('blocked_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    uniqueBlock: unique().on(table.blockerId, table.blockedId),
    blockedIdIndex: index('blocked_users_blocked_id_idx').on(table.blockedId),
    blockerIdIndex: index('blocked_users_blocker_id_idx').on(table.blockerId),
}));

// Episode Watches Table (Granular TV / Anime Episode Progress)
export const episodeWatches = pgTable('episode_watches', {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }).notNull(),
    tmdbId: integer('tmdb_id').notNull(),
    seasonNumber: integer('season_number').notNull(),
    episodeNumber: integer('episode_number').notNull(),
    episodeId: integer('episode_id'),
    episodeName: text('episode_name'),
    watchedAt: timestamp('watched_at').defaultNow().notNull(),
    rating: decimal('rating', { precision: 3, scale: 1 }),
    review: text('review'),
    postToFeed: boolean('post_to_feed').default(false).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
}, (table) => ({
    uniqueEpisodeWatch: unique().on(table.userId, table.tmdbId, table.seasonNumber, table.episodeNumber),
    userTmdbIdx: index('episode_watches_user_tmdb_idx').on(table.userId, table.tmdbId),
    userWatchedIdx: index('episode_watches_user_watched_idx').on(table.userId, table.watchedAt),
}));

// Relations Definitions
export const usersRelations = relations(users, ({ many }) => ({
    entries: many(entries),
    followers: many(follows, { relationName: 'followers' }),
    following: many(follows, { relationName: 'following' }),
    likes: many(likes),
    comments: many(comments),
    lists: many(lists),
    notifications: many(notifications),
    suggestionsSent: many(suggestions, { relationName: 'sentSuggestions' }),
    suggestionsReceived: many(suggestions, { relationName: 'receivedSuggestions' }),
    pushSubscriptions: many(pushSubscriptions),
    deviceTokens: many(deviceTokens),
    watchBuddyEntries: many(entryWatchBuddies),
}));

export const entriesRelations = relations(entries, ({ one, many }) => ({
    user: one(users, { fields: [entries.userId], references: [users.id], relationName: 'userEntries' }),
    suggestedByUser: one(users, { fields: [entries.suggestedByUserId], references: [users.id], relationName: 'suggestedEntries' }),
    likes: many(likes),
    comments: many(comments),
    watchBuddies: many(entryWatchBuddies),
}));

export const followsRelations = relations(follows, ({ one }) => ({
    follower: one(users, { fields: [follows.followerId], references: [users.id], relationName: 'followers' }),
    following: one(users, { fields: [follows.followingId], references: [users.id], relationName: 'following' }),
}));

export const likesRelations = relations(likes, ({ one }) => ({
    user: one(users, { fields: [likes.userId], references: [users.id] }),
    entry: one(entries, { fields: [likes.entryId], references: [entries.id] }),
}));

export const commentsRelations = relations(comments, ({ one, many }) => ({
    user: one(users, { fields: [comments.userId], references: [users.id] }),
    entry: one(entries, { fields: [comments.entryId], references: [entries.id] }),
    parentComment: one(comments, { fields: [comments.parentCommentId], references: [comments.id], relationName: 'replies' }),
    replies: many(comments, { relationName: 'replies' }),
}));

export const listsRelations = relations(lists, ({ one, many }) => ({
    user: one(users, { fields: [lists.userId], references: [users.id] }),
    items: many(listItems),
}));

export const listItemsRelations = relations(listItems, ({ one }) => ({
    list: one(lists, { fields: [listItems.listId], references: [lists.id] }),
    suggestedByUser: one(users, { fields: [listItems.suggestedByUserId], references: [users.id], relationName: 'suggestedListItems' }),
}));

export const notificationsRelations = relations(notifications, ({ one }) => ({
    user: one(users, { fields: [notifications.userId], references: [users.id] }),
}));

export const suggestionsRelations = relations(suggestions, ({ one }) => ({
    fromUser: one(users, { fields: [suggestions.fromUserId], references: [users.id], relationName: 'sentSuggestions' }),
    toUser: one(users, { fields: [suggestions.toUserId], references: [users.id], relationName: 'receivedSuggestions' }),
}));

export const pushSubscriptionsRelations = relations(pushSubscriptions, ({ one }) => ({
    user: one(users, { fields: [pushSubscriptions.userId], references: [users.id] }),
}));

export const deviceTokensRelations = relations(deviceTokens, ({ one }) => ({
    user: one(users, { fields: [deviceTokens.userId], references: [users.id] }),
}));

export const episodeWatchesRelations = relations(episodeWatches, ({ one }) => ({
    user: one(users, { fields: [episodeWatches.userId], references: [users.id] }),
}));

export const entryWatchBuddiesRelations = relations(entryWatchBuddies, ({ one }) => ({
    entry: one(entries, { fields: [entryWatchBuddies.entryId], references: [entries.id] }),
    user: one(users, { fields: [entryWatchBuddies.userId], references: [users.id] }),
}));

export type EpisodeWatch = typeof episodeWatches.$inferSelect;
export type NewEpisodeWatch = typeof episodeWatches.$inferInsert;
export type EntryWatchBuddy = typeof entryWatchBuddies.$inferSelect;
export type NewEntryWatchBuddy = typeof entryWatchBuddies.$inferInsert;

