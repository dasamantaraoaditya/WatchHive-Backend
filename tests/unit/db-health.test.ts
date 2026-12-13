/**
 * DB Resilience & Pool Health Check Unit Tests
 */

import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
    sanitizePostgresUrl,
    buildPoolOptions,
    createManagedDbPool,
} from '../../src/db/pool-utils.js';

describe('Database Resilience & Pool Watchdog Tests', () => {
    let errorSpy: jest.SpiedFunction<typeof console.error>;
    let warnSpy: jest.SpiedFunction<typeof console.warn>;

    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
    });

    describe('sanitizePostgresUrl', () => {
        it('strips pgbouncer=true while preserving sslmode=require and other params', () => {
            const input =
                'postgresql://user:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require';
            expect(sanitizePostgresUrl(input)).toBe(
                'postgresql://user:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=require'
            );
        });

        it('preserves clean URLs without pgbouncer parameter', () => {
            const input = 'postgresql://user:pass@localhost:5432/watchhive?sslmode=require';
            expect(sanitizePostgresUrl(input)).toBe(input);
        });

        it('handles empty and malformed strings gracefully', () => {
            expect(sanitizePostgresUrl('')).toBe('');
            expect(sanitizePostgresUrl('not-a-valid-url')).toBe('not-a-valid-url');
        });
    });

    describe('buildPoolOptions', () => {
        it('configures Supavisor-safe timeouts, socket rotation, keepalive, and statement_timeout', () => {
            const opts = buildPoolOptions(
                'postgresql://user:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres'
            );
            expect(opts.max).toBe(10);
            expect(opts.idle_timeout).toBe(20);
            expect(opts.connect_timeout).toBe(10);
            expect(opts.max_lifetime).toBe(300);
            expect(opts.keep_alive).toBe(30);
            expect(opts.fetch_types).toBe(false);
            expect(opts.prepare).toBe(false);
            expect(opts.ssl).toBe('require');
            expect(opts.connection).toEqual({ statement_timeout: 15000 });
        });
    });

    describe('createManagedDbPool / checkDbHealth / resetDbPool', () => {
        const makeFactory = (implRef: { fn: () => Promise<unknown> }) => {
            const clients: Array<{ end: jest.Mock<() => Promise<void>> }> = [];
            const factory = jest.fn((_conn: string) => {
                const endMock = jest.fn(async () => undefined);
                const sqlTag: any = () => implRef.fn();
                sqlTag.end = endMock;
                sqlTag.options = { parsers: {}, serializers: {} };
                clients.push({ end: endMock });
                return sqlTag;
            });
            return { clients, factory };
        };

        it('returns true when SELECT 1 resolves within timeout', async () => {
            const impl = { fn: () => Promise.resolve([{ '?column?': 1 }]) };
            const { factory } = makeFactory(impl);
            const pool = createManagedDbPool('postgresql://localhost:5432/db', {
                clientFactory: factory as any,
            });

            const healthy = await pool.checkDbHealth(200, true);
            expect(healthy).toBe(true);
            expect(factory).toHaveBeenCalledTimes(1);
            await pool.closeDbPool();
        });

        it('fails fast when query hangs and recycles stale pool automatically', async () => {
            const impl = { fn: () => new Promise(() => {}) };
            const { clients, factory } = makeFactory(impl);
            const pool = createManagedDbPool(
                'postgresql://user:pass@aws-0.pooler.supabase.com:6543/postgres?pgbouncer=true',
                { cooldownMs: 15_000, clientFactory: factory as any }
            );

            // Stripped pgbouncer param passed to factory
            expect(factory).toHaveBeenCalledTimes(1);
            expect(factory.mock.calls[0][0]).toBe(
                'postgresql://user:pass@aws-0.pooler.supabase.com:6543/postgres'
            );

            const staleClient = clients[0];
            const startedAt = Date.now();
            const healthy = await pool.checkDbHealth(40, true);
            const elapsedMs = Date.now() - startedAt;

            expect(healthy).toBe(false);
            expect(elapsedMs).toBeLessThan(500);
            expect(factory).toHaveBeenCalledTimes(2);
            expect(staleClient.end).toHaveBeenCalledWith({ timeout: 2 });

            // Subsequent reset within cooldown is debounced unless force=true
            expect(pool.resetDbPool(false)).toBe(false);
            expect(factory).toHaveBeenCalledTimes(2);
            expect(pool.resetDbPool(true)).toBe(true);
            expect(factory).toHaveBeenCalledTimes(3);

            await pool.closeDbPool();
        });

        it('routes queries through fresh client via proxy after recycle', async () => {
            let shouldHang = true;
            const impl = {
                fn: () =>
                    shouldHang ? Promise.reject(new Error('socket dropped')) : Promise.resolve([{ ok: 1 }]),
            };
            const { factory } = makeFactory(impl);
            const pool = createManagedDbPool('postgresql://localhost:5432/db', {
                cooldownMs: 0,
                clientFactory: factory as any,
            });

            expect(await pool.checkDbHealth(200, true)).toBe(false);
            expect(factory).toHaveBeenCalledTimes(2);

            shouldHang = false;
            expect(await pool.checkDbHealth(200, true)).toBe(true);
            expect(factory).toHaveBeenCalledTimes(2);

            await pool.closeDbPool();
        });
    });
});
