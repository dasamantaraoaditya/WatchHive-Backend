import 'dotenv/config';
import { closeDbPool } from '../db/index.js';
import notificationService from '../services/notification.service.js';

function parseArgs(argv: string[]) {
    let year = new Date().getUTCFullYear();
    let dryRun = false;
    let skipPush = false;
    const userIds: string[] = [];

    for (const arg of argv) {
        if (arg === '--dry-run') {
            dryRun = true;
        } else if (arg === '--skip-push') {
            skipPush = true;
        } else if (arg.startsWith('--year=')) {
            const parsed = parseInt(arg.slice('--year='.length), 10);
            if (!Number.isNaN(parsed)) year = parsed;
        } else if (arg.startsWith('--user-id=')) {
            const id = arg.slice('--user-id='.length).trim();
            if (id) userIds.push(id);
        }
    }

    return { year, dryRun, skipPush, userIds };
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    console.log('[YearReviewBroadcast] Running with options:', opts);

    try {
        const result = await notificationService.broadcastYearReview({
            year: opts.year,
            dryRun: opts.dryRun,
            skipPush: opts.skipPush,
            userIds: opts.userIds.length > 0 ? opts.userIds : undefined,
        });

        console.log('[YearReviewBroadcast] Result:', JSON.stringify(result, null, 2));
    } finally {
        await closeDbPool();
    }
}

main()
    .then(() => {
        process.exit(0);
    })
    .catch((err) => {
        console.error('[YearReviewBroadcast] Failed:', err);
        process.exit(1);
    });
