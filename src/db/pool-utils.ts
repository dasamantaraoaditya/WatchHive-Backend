import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;
type SqlInvoker = (...args: unknown[]) => unknown;
type PostgresFactory = (
    connectionString: string,
    options: postgres.Options<Record<string, never>>
) => postgres.Sql;

/**
 * Strips Prisma-only query parameters (such as `pgbouncer=true`) that `postgres.js`
 * does not need (`prepare: false` handles PgBouncer/Supavisor transaction pooling).
 */
export function sanitizePostgresUrl(urlStr: string): string {
    if (!urlStr) return urlStr;
    try {
        const parsed = new URL(urlStr);
        if (parsed.searchParams.has('pgbouncer')) {
            parsed.searchParams.delete('pgbouncer');
            return parsed.toString();
        }
        return urlStr;
    } catch {
        return urlStr;
    }
}

export function buildPoolOptions(
    connectionString: string
): postgres.Options<Record<string, never>> {
    const isSslNeeded =
        connectionString.includes('supabase') ||
        connectionString.includes('neon.tech') ||
        connectionString.includes('render.com') ||
        connectionString.includes('railway.app');

    return {
        max: 10,
        idle_timeout: 20,      // Recycle idle connections before Supavisor/NAT silently drops them
        connect_timeout: 10,   // Fail dead TCP handshakes quickly
        max_lifetime: 60 * 5,  // Proactively rotate connections every 5m to prevent stale sockets
        keep_alive: 30,        // TCP keepalive probe interval in seconds
        fetch_types: false,    // Avoid extra catalog round-trips on pooler reconnects
        ssl: isSslNeeded ? ('require' as const) : false,
        prepare: false,        // Required for PgBouncer / Supabase transaction pooler (port 6543)
        connection: {
            statement_timeout: 15000, // Prevent any hung query from holding a pool slot forever
        },
    };
}

export interface ManagedDbPool {
    client: postgres.Sql;
    db: DrizzleDb;
    resetDbPool: (force?: boolean) => boolean;
    closeDbPool: () => Promise<void>;
    checkDbHealth: (timeoutMs?: number, resetOnFailure?: boolean) => Promise<boolean>;
    startDbHealthWatchdog: (intervalMs?: number) => void;
    stopDbHealthWatchdog: () => void;
}

export interface CreateManagedDbPoolOptions {
    cooldownMs?: number;
    clientFactory?: PostgresFactory;
}

export function createManagedDbPool(
    rawConnectionString: string,
    opts: CreateManagedDbPoolOptions = {}
): ManagedDbPool {
    const connectionString = sanitizePostgresUrl(rawConnectionString);
    const poolOptions = buildPoolOptions(connectionString);
    const createClient: PostgresFactory =
        opts.clientFactory ?? ((conn, options) => postgres(conn, options));
    const cooldownMs = opts.cooldownMs ?? 15_000;

    let activeClient: postgres.Sql = createClient(connectionString, poolOptions);
    let activeDb: DrizzleDb = drizzle(activeClient, { schema });
    let lastPoolResetAt = 0;
    let watchdogTimer: ReturnType<typeof setInterval> | null = null;

    const client: postgres.Sql = new Proxy(
        ((...args: unknown[]) =>
            (activeClient as unknown as SqlInvoker)(...args)) as unknown as postgres.Sql,
        {
            apply(_target, thisArg, args) {
                return Reflect.apply(activeClient as unknown as SqlInvoker, thisArg, args);
            },
            get(_target, prop) {
                const val = Reflect.get(activeClient, prop, activeClient);
                return typeof val === 'function' ? val.bind(activeClient) : val;
            },
        }
    );

    const db: DrizzleDb = new Proxy({} as DrizzleDb, {
        get(_target, prop) {
            const val = Reflect.get(activeDb as object, prop, activeDb);
            return typeof val === 'function' ? val.bind(activeDb) : val;
        },
    });

    const resetDbPool = (force = false): boolean => {
        const now = Date.now();
        if (!force && now - lastPoolResetAt < cooldownMs) {
            return false;
        }
        lastPoolResetAt = now;

        const staleClient = activeClient;
        activeClient = createClient(connectionString, poolOptions);
        activeDb = drizzle(activeClient, { schema });

        staleClient.end({ timeout: 2 }).catch((err) => {
            console.warn('[DB] Stale pool shutdown warning:', err?.message || err);
        });

        return true;
    };

    const closeDbPool = async (): Promise<void> => {
        await activeClient.end({ timeout: 3 }).catch(() => {});
    };

    const checkDbHealth = async (
        timeoutMs = 4000,
        resetOnFailure = true
    ): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const timeoutPromise = new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(`Database health check timed out after ${timeoutMs}ms`));
                }, timeoutMs);
                if (typeof timer.unref === 'function') {
                    timer.unref();
                }
            });

            await Promise.race([activeClient`SELECT 1`, timeoutPromise]);
            return true;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            console.error('Database health check failed:', message);
            if (resetOnFailure) {
                const didReset = resetDbPool();
                if (didReset) {
                    console.warn('[DB] Recycled postgres connection pool after failed health check.');
                }
            }
            return false;
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    };

    const startDbHealthWatchdog = (intervalMs = 60_000): void => {
        if (watchdogTimer) return;
        if (process.env.NODE_ENV === 'test') return;

        watchdogTimer = setInterval(() => {
            checkDbHealth(4000, true).catch(() => {});
        }, intervalMs);

        if (typeof watchdogTimer.unref === 'function') {
            watchdogTimer.unref();
        }
    };

    const stopDbHealthWatchdog = (): void => {
        if (watchdogTimer) {
            clearInterval(watchdogTimer);
            watchdogTimer = null;
        }
    };

    return {
        client,
        db,
        resetDbPool,
        closeDbPool,
        checkDbHealth,
        startDbHealthWatchdog,
        stopDbHealthWatchdog,
    };
}
