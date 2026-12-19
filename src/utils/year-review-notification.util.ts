export interface YearReviewNotificationContent {
    campaignKey: string;
    year: number;
    title: string;
    message: string;
    directions: string[];
    url: string;
}

export function buildYearReviewNotificationContent(year: number): YearReviewNotificationContent {
    return {
        campaignKey: `year_review_${year}`,
        year,
        title: `Your ${year} Year-End Review is Ready!`,
        message: `Relive everything you watched in ${year} — your top genres, friends who inspired you, and favorite picks.`,
        directions: [
            'Tap here or open Profile → Show Your Year-End Review anytime.',
            'Swipe through your 5 personalized Rewind slides.',
            'Tap Share on Slide 5 (or any card) to post a Story/Post card or copy your shareable link.',
        ],
        url: `/watch-hive/year-review?year=${year}`,
    };
}
