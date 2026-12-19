# 🚀 Deployment & CI/CD Guide

This project follows a professional **"Ship on Push"** workflow.

## 🏗️ Architecture
1. **Push**: You push code to GitHub.
2. **CI (GitHub Actions)**: Automated tests and linting run immediately.
3. **CD (Railway)**: If tests pass, Railway automatically builds and deploys the new version.

---

## 🛠️ How to Ship New Features

### 1. Simple Push
Just push your changes to the `main` branch.
```bash
git add .
git commit -m "feat: your feature"
git push origin main
```

### 2. Automatic Checks
- Check the **Actions** tab on GitHub to see the progress of tests.
- If a test fails, the deployment to Railway will be blocked to protect your production site.

### 3. Live on Railway
- Once tests pass (green checkmark), Railway starts the deployment.
- Check your [Railway Dashboard](https://railway.app/) for the live status.

---

## 📋 Manual Deployment
If you ever need to deploy manually from your terminal:
```bash
railway up
```

## 🧪 Running Tests Locally
Before pushing, it's good practice to run tests locally:
```bash
bun run lint    # Check for code style
bun run test    # Run automated test suite
```

> [!NOTE]
> Local tests might show SSL errors when connecting to the production database. This is a safety feature. The GitHub CI environment handles this automatically for you.

---

## 📡 Observability & Uptime Alerts

WatchersHive uses **lean, out-of-app observability** so monitoring never degrades app speed or leaks into user features:

### 1. Structured Failure & Slow-Request Logs (Railway)
- `requestLoggerMiddleware` (`src/middleware/request-logger.middleware.ts`) emits 1-line structured JSON **only** on failing requests (`statusCode >= 400`) or slow requests (`durationMs >= 2000ms`, configurable via `SLOW_REQUEST_THRESHOLD_MS`).
- Useful **Railway Log Explorer** filters:
  - `@type:http_request` — all failing or slow requests
  - `@statusCode:>=500` — server crashes / DB failures
  - `@statusCode:429` — rate-limit rejections
  - `@durationMs:>=2000` — slow endpoints

### 2. External Uptime & Latency Monitor (GitHub Actions)
- Workflow: `.github/workflows/uptime-monitor.yml` runs `node scripts/uptime-check.mjs` every 10 minutes independently of Railway and Vercel.
- Probes Production API `/health` (asserts `"database": "connected"`), `/api/v1/app/version` (checks latency and `ratelimit` remaining headroom), `https://www.watchershive.com/`, and `/watch-hive/login`.
- Test locally without sending alerts:
  ```bash
  npm run monitor:uptime -- --dry-run
  ```
- **Required GitHub Repository Secrets** (`Settings → Secrets and variables → Actions`):
  - `RESEND_API_KEY` — enables Resend alert emails when checks fail
  - `ALERT_EMAIL` *(optional)* — comma-separated recipients (defaults to `dasamantarao.aditya@gmail.com`)
  - `ALERT_WEBHOOK_URL` *(optional)* — Slack/Discord webhook URL for instant chat alerts
