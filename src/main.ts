import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import helmet from 'helmet';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { AppModule } from './app.module.js';
import { GlobalHttpExceptionFilter } from './common/http-exception.filter.js';
import { TelegramWebhookService } from './telegram/telegram-webhook.service.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  app.useGlobalFilters(new GlobalHttpExceptionFilter());
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    }),
  );
  app.use(cookieParser());
  // Gzip JSON/text responses (catalog payloads shrink ~80%). Images are
  // already compressed formats and are skipped by the default filter.
  app.use(compression({ threshold: 1024 }));

  const configuredOrigins = (process.env.FRONTEND_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isAllowedOrigin = (origin?: string) => {
    if (!origin) return true;
    if (configuredOrigins.includes(origin)) return true;
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
      return true;
    if (/^https:\/\/[a-zA-Z0-9_-]+\.vercel\.app$/.test(origin)) return true;
    return false;
  };

  app.enableCors({
    origin: (origin: string | undefined, callback) => {
      callback(null, isAllowedOrigin(origin));
    },
    credentials: true,
  });

  // API data must never be cached. cPanel/LiteSpeed adds
  // "Cache-Control: public, max-age=2592000" to responses that have none,
  // which made browsers show deleted products and stale stock for 30 days.
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    const url = req.originalUrl || req.url;
    if (url.startsWith('/api/') && !url.startsWith('/api/uploads')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
    next();
  });

  // Local storage: ensure uploads directory and subdirectories exist
  const uploadsDir = path.join(process.cwd(), 'uploads');
  fs.mkdirSync(path.join(uploadsDir, 'products'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'receipts'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'face'), { recursive: true });

  // Uploaded files get random UUID names and are never overwritten, so they
  // can be cached by browsers / Telegram / CDNs for a year without revalidation.
  const staticOpts: Parameters<typeof express.static>[1] = {
    maxAge: '365d',
    immutable: true,
    index: false,
    fallthrough: true,
  };

  // Serve static assets from /uploads
  app.use('/uploads', express.static(uploadsDir, staticOpts));
  app.use('/api/uploads', express.static(uploadsDir, staticOpts));

  // Serve direct sub-routes for legacy image links (/products, /recipient, /receipts, /face)
  // NOTE: Do NOT mount /api/products as static because /api/products is the REST API endpoint!
  app.use(
    '/products',
    express.static(path.join(uploadsDir, 'products'), staticOpts),
  );
  app.use(
    '/receipts',
    express.static(path.join(uploadsDir, 'receipts'), staticOpts),
  );
  app.use(
    '/recipient',
    express.static(path.join(uploadsDir, 'receipts'), staticOpts),
  );
  app.use('/face', express.static(path.join(uploadsDir, 'face'), staticOpts));

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  app.setGlobalPrefix('api', { exclude: ['health'] });

  // Mount the Telegraf webhook middleware BEFORE listen() so Express registers
  // the route before any requests arrive. In polling mode this is a no-op.
  const webhookService = app.get(TelegramWebhookService);
  webhookService.mount(app);

  const port = process.env.PORT ?? 4000;
  // Close the DB pool when Passenger/cPanel stops or recycles this process,
  // so old processes don't keep Postgres connection slots busy.
  app.enableShutdownHooks();
  await app.listen(port);
  console.log(`Backend running on http://localhost:${port}/api`);

  // Register the webhook URL with Telegram AFTER the server is listening.
  // In polling mode this is a no-op.
  await webhookService.syncWebhook();
}
bootstrap().catch((err) => {
  console.error('Bootstrap failed:', err);
  process.exit(1);
});
