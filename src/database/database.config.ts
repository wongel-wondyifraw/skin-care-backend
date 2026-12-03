import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { AdminUser } from '../admin-user/admin-user.entity.js';
import { SkinType } from '../skin-type/skin-type.entity.js';
import { Category } from '../category/category.entity.js';
import { Product } from '../product/product.entity.js';
import { ProductVariant } from '../product/product-variant.entity.js';
import { Customer } from '../customer/customer.entity.js';
import { CustomerMessage } from '../customer/customer-message.entity.js';
import { SkinAnalysis } from '../skin-analysis/skin-analysis.entity.js';
import { Order } from '../order/order.entity.js';
import { Setting } from '../settings/setting.entity.js';
import { AdminNotification } from '../notification/admin-notification.entity.js';
import { Cart } from '../cart/cart.entity.js';
import { PickupLocation } from '../pickup-location/pickup-location.entity.js';

const logger = new Logger('Database');

export const DB_ENTITIES = [
  AdminUser,
  SkinType,
  Category,
  Product,
  ProductVariant,
  Customer,
  CustomerMessage,
  SkinAnalysis,
  Order,
  Setting,
  AdminNotification,
  Cart,
  PickupLocation,
];

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value.trim() === '') return fallback;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

function int(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * PostgreSQL connection for every host we deploy to:
 *
 * - Supabase / Neon / Render: set DATABASE_URL (SSL on by default).
 * - cPanel "PostgreSQL Databases": set DB_HOST/DB_PORT/DB_USERNAME/
 *   DB_PASSWORD/DB_NAME (same machine → SSL off), and
 *   DB_INSTALL_EXTENSIONS=false because cPanel users can't CREATE EXTENSION.
 */
export function buildTypeOrmOptions(
  config: ConfigService,
): TypeOrmModuleOptions {
  const get = (key: string) => config.get<string>(key);
  const url = get('DATABASE_URL')?.trim();

  const sslOn = flag(get('DB_SSL'), Boolean(url));
  const ssl = sslOn
    ? { rejectUnauthorized: flag(get('DB_SSL_REJECT_UNAUTHORIZED'), false) }
    : false;

  // With extensions disabled, UUID defaults use gen_random_uuid(): built into
  // PostgreSQL 13+, and provided by createDataSource() on 10–12.
  const installExtensions = flag(get('DB_INSTALL_EXTENSIONS'), true);

  const connection = url
    ? { url }
    : {
        host: get('DB_HOST') || 'localhost',
        port: int(get('DB_PORT'), 5432),
        username: get('DB_USERNAME') || 'postgres',
        password: get('DB_PASSWORD') ?? '',
        database: get('DB_NAME') || 'medaf_skincare',
      };

  return {
    type: 'postgres',
    ...connection,
    entities: DB_ENTITIES,
    // Tables are created/updated from the entities on boot. Keep this on
    // until proper migrations exist — the app relies on it.
    synchronize: flag(get('DB_SYNCHRONIZE'), true),
    ssl,
    installExtensions,
    ...(installExtensions ? {} : { uuidExtension: 'pgcrypto' as const }),
    // Shared hosting caps connections server-wide; keep the pool small and
    // hand idle connections back quickly so sleeping/extra app processes
    // don't hold slots ("remaining connection slots are reserved…").
    // On a shared server other accounts can use up every slot. DB_POOL_MIN
    // keeps that many connections open once made, so the app holds its own
    // seats instead of giving them back and being refused later.
    extra: {
      max: int(get('DB_POOL_MAX'), 10),
      min: Math.min(
        Math.max(0, Math.floor(Number(get('DB_POOL_MIN') ?? 0)) || 0),
        int(get('DB_POOL_MAX'), 10),
      ),
      keepAlive: true,
      idleTimeoutMillis: int(get('DB_IDLE_TIMEOUT_MS'), 10_000),
      connectionTimeoutMillis: int(get('DB_CONNECT_TIMEOUT_MS'), 15_000),
      application_name: 'medaf-backend',
    },
    retryAttempts: int(get('DB_RETRY_ATTEMPTS'), 10),
    retryDelay: 3000,
  };
}

/**
 * Portable gen_random_uuid() for PostgreSQL 10–12.
 *
 * PostgreSQL 13+ ships gen_random_uuid() built in. Older versions only get it
 * from the pgcrypto / uuid-ossp extensions, which shared cPanel users are not
 * allowed to install. A plain SQL function can be created by any database
 * owner, so we provide one (RFC 4122 version-4 format) when it is missing.
 * Uniqueness, not secrecy, is what IDs need here.
 */
const UUID_FALLBACK_SQL = `
CREATE OR REPLACE FUNCTION gen_random_uuid() RETURNS uuid
LANGUAGE sql VOLATILE AS $fn$
  SELECT (
    substr(h, 1, 8) || '-' ||
    substr(h, 9, 4) || '-' ||
    '4' || substr(h, 14, 3) || '-' ||
    substr('89ab', floor(random() * 4)::int + 1, 1) || substr(h, 18, 3) || '-' ||
    substr(h, 21, 12)
  )::uuid
  FROM (
    SELECT md5(
      random()::text || random()::text ||
      clock_timestamp()::text || pg_backend_pid()::text
    ) AS h
  ) s
$fn$;
`;

async function ensureUuidFunction(ds: DataSource): Promise<void> {
  const rows: unknown[] = await ds.query(
    `SELECT 1 FROM pg_proc WHERE proname = 'gen_random_uuid' AND pronargs = 0 LIMIT 1`,
  );
  if (rows.length > 0) return; // built in (13+) or already created
  await ds.query(UUID_FALLBACK_SQL);
  logger.log(
    'PostgreSQL < 13 detected: installed portable gen_random_uuid() function',
  );
}

/**
 * Builds the DataSource ourselves so the UUID function exists BEFORE
 * TypeORM synchronises tables whose id columns default to gen_random_uuid().
 */
export async function createDataSource(
  options?: DataSourceOptions,
): Promise<DataSource> {
  if (!options) throw new Error('Missing database options');
  const synchronize = Boolean(options.synchronize);
  const ds = new DataSource({ ...options, synchronize: false });
  await ds.initialize();
  try {
    await ensureUuidFunction(ds);
    if (synchronize) await ds.synchronize();
  } catch (err) {
    await ds.destroy().catch(() => undefined);
    throw err;
  }
  return ds;
}
