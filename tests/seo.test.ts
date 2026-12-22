import { describe, it, expect } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import seoRoutes, {
    buildSitemapXml,
    normalizeCanonicalPath,
    resolveStaticRouteSeo,
    SITE_ORIGIN,
} from '../src/routes/seo.routes.js';

const testApp = express();
testApp.use('/api/v1/seo', seoRoutes);

describe('SEO Route Helpers & Endpoints', () => {
    describe('normalizeCanonicalPath', () => {
        it('normalizes legacy and alias paths to canonical /watch-hive paths', () => {
            expect(normalizeCanonicalPath('/')).toBe('/');
            expect(normalizeCanonicalPath('/watch-hive/')).toBe('/watch-hive');
            expect(normalizeCanonicalPath('/watchers-hive/support')).toBe('/watch-hive/support');
            expect(normalizeCanonicalPath('/watcher-hive/privacy')).toBe('/watch-hive/privacy');
            expect(normalizeCanonicalPath('/movie/550')).toBe('/watch-hive/details/movie/550');
            expect(normalizeCanonicalPath('/tv/1399')).toBe('/watch-hive/details/tv/1399');
            expect(normalizeCanonicalPath('/details/movie/550')).toBe('/watch-hive/details/movie/550');
            expect(normalizeCanonicalPath('/user/aditya')).toBe('/watch-hive/profile/aditya');
            expect(normalizeCanonicalPath('/rankings/abc-123')).toBe('/watch-hive/rankings/abc-123');
            expect(normalizeCanonicalPath('/support?ref=test')).toBe('/watch-hive/support');
        });
    });

    describe('resolveStaticRouteSeo', () => {
        it('returns indexable rich metadata with store links for landing route', () => {
            const meta = resolveStaticRouteSeo('/');
            expect(meta.noindex).toBe(false);
            expect(meta.canonicalUrl).toBe(`${SITE_ORIGIN}/`);
            expect(meta.title).toContain('WatchersHive');
            expect(JSON.stringify(meta.jsonLd)).toContain('6824903815');
            expect(JSON.stringify(meta.jsonLd)).toContain('com.watchhive.watchhive_mobile');
        });

        it('marks private routes as noindex', () => {
            const meta = resolveStaticRouteSeo('/watch-hive/feed');
            expect(meta.noindex).toBe(true);
        });
    });

    describe('buildSitemapXml', () => {
        it('escapes XML entities and emits valid sitemap structure', () => {
            const xml = buildSitemapXml([
                {
                    loc: `${SITE_ORIGIN}/watch-hive/profile/a&b`,
                    lastmod: '2026-12-22',
                    changefreq: 'weekly',
                    priority: '0.7',
                },
            ]);
            expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
            expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
            expect(xml).toContain('https://www.watchershive.com/watch-hive/profile/a&amp;b');
            expect(xml).toContain('<lastmod>2026-12-22</lastmod>');
        });
    });

    describe('HTTP endpoints', () => {
        it('GET /api/v1/seo/metadata returns structured metadata for static routes', async () => {
            const res = await request(testApp).get('/api/v1/seo/metadata?path=/support').expect(200);
            expect(res.body.canonicalPath).toBe('/watch-hive/support');
            expect(res.body.noindex).toBe(false);
            expect(res.body.title).toContain('Support');
        });

        it('GET /api/v1/seo/sitemap.xml serves valid XML with Cache-Control', async () => {
            const res = await request(testApp).get('/api/v1/seo/sitemap.xml').expect(200);
            expect(res.headers['content-type']).toContain('application/xml');
            expect(res.text).toContain('<urlset');
            expect(res.text).toContain('https://www.watchershive.com/</loc>');
            expect(res.text).toContain('https://www.watchershive.com/watch-hive/support</loc>');
        });
    });
});
