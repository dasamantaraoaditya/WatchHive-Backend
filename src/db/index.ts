import { config } from '../config.js';
import { createManagedDbPool, sanitizePostgresUrl } from './pool-utils.js';

// Required for Supabase/Neon connection with self-signed certificates in some environments
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

export { sanitizePostgresUrl };

const managedPool = createManagedDbPool(config.database.url);

export const client = managedPool.client;
export const db = managedPool.db;
export const resetDbPool = managedPool.resetDbPool;
export const closeDbPool = managedPool.closeDbPool;
export const checkDbHealth = managedPool.checkDbHealth;
export const startDbHealthWatchdog = managedPool.startDbHealthWatchdog;
export const stopDbHealthWatchdog = managedPool.stopDbHealthWatchdog;

export default db;
