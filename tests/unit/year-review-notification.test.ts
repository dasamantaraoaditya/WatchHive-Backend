import { describe, it, expect } from '@jest/globals';
import { buildYearReviewNotificationContent } from '../../src/utils/year-review-notification.util.js';

describe('Year-End Review Notification Content', () => {
    it('builds campaign key, directions to view & share, and deep link url', () => {
        const content = buildYearReviewNotificationContent(2026);

        expect(content.campaignKey).toBe('year_review_2026');
        expect(content.year).toBe(2026);
        expect(content.title).toContain('2026 Year-End Review');
        expect(content.url).toBe('/watch-hive/year-review?year=2026');
        expect(content.directions.length).toBeGreaterThanOrEqual(3);
        expect(content.directions.join(' ')).toContain('Profile');
        expect(content.directions.join(' ')).toContain('Share');
    });
});
