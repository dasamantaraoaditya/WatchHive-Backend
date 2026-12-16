#!/usr/bin/env node

/**
 * WatchersHive Out-of-Band External Uptime & Latency Monitor.
 * Runs completely outside Railway/Vercel so alerts still fire if an app service is down.
 *
 * Usage:
 *   node scripts/uptime-check.mjs
 *   node scripts/uptime-check.mjs --dry-run
 */

const isDryRun = process.argv.includes('--dry-run');
const apiBase = (process.env.MONITOR_API_URL || 'https://watchhive-api-production.up.railway.app').replace(/\/+$/, '');
const webBase = (process.env.MONITOR_WEB_URL || 'https://www.watchershive.com').replace(/\/+$/, '');

const TARGETS = [
    {
        name: 'Production API Health',
        url: `${apiBase}/health`,
        maxLatencyMs: 6000,
        validateJson: (body) => body?.status === 'ok' && body?.database === 'connected',
    },
    {
        name: 'Production API Version & Rate Limit',
        url: `${apiBase}/api/v1/app/version`,
        maxLatencyMs: 6000,
        checkRateLimit: true,
    },
    {
        name: 'Production Web Landing',
        url: `${webBase}/`,
        maxLatencyMs: 8000,
    },
    {
        name: 'Production Web Login Route',
        url: `${webBase}/watch-hive/login`,
        maxLatencyMs: 8000,
    },
];

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

async function checkTarget(target) {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
        const res = await fetch(target.url, {
            method: 'GET',
            redirect: 'follow',
            signal: controller.signal,
            headers: { 'User-Agent': 'WatchersHive-External-Monitor/1.0' },
        });
        clearTimeout(timer);
        const latencyMs = Date.now() - start;

        let failureReason = null;
        if (res.status >= 400) {
            failureReason = `HTTP ${res.status}`;
        } else if (latencyMs > target.maxLatencyMs) {
            failureReason = `Slow response (${latencyMs}ms > ${target.maxLatencyMs}ms)`;
        }

        if (!failureReason && target.validateJson) {
            const json = await res.json().catch(() => null);
            if (!target.validateJson(json)) {
                failureReason = `Health payload degraded: ${JSON.stringify(json)}`;
            }
        }

        let rateLimitNote = null;
        if (target.checkRateLimit) {
            const rl = res.headers.get('ratelimit') || '';
            const rem = rl.match(/remaining=(\d+)/);
            const lim = rl.match(/limit=(\d+)/);
            if (rem && lim) {
                const remaining = Number(rem[1]);
                const limit = Number(lim[1]);
                const ratio = limit > 0 ? remaining / limit : 1;
                rateLimitNote = `${remaining}/${limit} remaining`;
                if (ratio < 0.05) {
                    failureReason = `Rate-limit near exhaustion (${rateLimitNote})`;
                }
            }
        }

        return {
            name: target.name,
            url: target.url,
            ok: !failureReason,
            status: res.status,
            latencyMs,
            rateLimitNote,
            reason: failureReason || 'OK',
        };
    } catch (err) {
        clearTimeout(timer);
        return {
            name: target.name,
            url: target.url,
            ok: false,
            status: 0,
            latencyMs: Date.now() - start,
            rateLimitNote: null,
            reason: err?.message || 'Network/Timeout error',
        };
    }
}

async function sendAlerts(failures, results) {
    const logsUrl =
        process.env.RAILWAY_LOGS_URL ||
        'https://railway.com/project/f1f06195-5bdf-4e07-9260-e0e4ff07ee76/service/995319c0-f614-4c9f-a4e2-61dd7d3b90f6?environmentId=fbe2f983-3efd-405b-9653-19d112ff3019';
    const subject = `🚨 [WatchersHive PROD ALERT] ${failures.length} check(s) failing`;
    const summaryLines = results.map(
        (r) =>
            `${r.ok ? '✅' : '❌'} ${r.name}: ${r.reason} (${r.status || 'ERR'}, ${r.latencyMs}ms${r.rateLimitNote ? `, ${r.rateLimitNote}` : ''})`
    );
    const textBody = `${subject}\n\n${summaryLines.join('\n')}\n\nRailway Logs: ${logsUrl}`;

    const webhookUrl = process.env.ALERT_WEBHOOK_URL?.trim();
    if (webhookUrl) {
        try {
            await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: textBody, failures, results }),
            });
            console.log('Webhook alert sent.');
        } catch (err) {
            console.error('Webhook alert failed:', err?.message || err);
        }
    }

    const resendKey = process.env.RESEND_API_KEY?.trim();
    const alertEmail = (process.env.ALERT_EMAIL || 'dasamantarao.aditya@gmail.com').trim();
    if (resendKey && alertEmail) {
        try {
            const resp = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${resendKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    from: 'WatchersHive Monitor <support@watchershive.com>',
                    to: alertEmail.split(',').map((s) => s.trim()).filter(Boolean),
                    subject,
                    text: textBody,
                    html: `<div style="font-family:Inter,sans-serif;background:#FFF9F0;padding:24px;color:#2D2926;">
                      <div style="max-width:600px;margin:0 auto;background:#fff;border:1.5px solid #FFB700;border-radius:14px;padding:20px;">
                        <h2 style="margin:0 0 12px;">${escapeHtml(subject)}</h2>
                        <ul style="padding-left:18px;line-height:1.7;">
                          ${results
                              .map(
                                  (r) =>
                                      `<li><strong>${escapeHtml(r.name)}</strong>: ${r.ok ? '✅ OK' : `❌ ${escapeHtml(r.reason)}`} (${r.latencyMs}ms)</li>`
                              )
                              .join('')}
                        </ul>
                        <a href="${escapeHtml(logsUrl)}" style="display:inline-block;margin-top:12px;background:#FFB700;color:#262626;font-weight:800;padding:10px 16px;border-radius:10px;text-decoration:none;">Open Railway Logs</a>
                      </div>
                    </div>`,
                }),
            });
            console.log(`Resend email alert status: ${resp.status}`);
        } catch (err) {
            console.error('Resend email alert failed:', err?.message || err);
        }
    }
}

async function main() {
    const results = await Promise.all(TARGETS.map(checkTarget));
    console.log(JSON.stringify({ checkedAt: new Date().toISOString(), results }, null, 2));

    const failures = results.filter((r) => !r.ok);
    if (failures.length > 0) {
        if (!isDryRun) {
            await sendAlerts(failures, results);
            process.exit(1);
        }
        console.warn(`Dry-run observed ${failures.length} failure(s); skipping alert dispatch.`);
    }
}

main().catch((err) => {
    console.error('Monitor fatal error:', err);
    process.exit(1);
});
