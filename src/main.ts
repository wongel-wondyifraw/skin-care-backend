import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import cookieParser from 'cookie-parser';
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

  // Local storage: ensure uploads directory and subdirectories exist
  const uploadsDir = path.join(process.cwd(), 'uploads');
  fs.mkdirSync(path.join(uploadsDir, 'products'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'receipts'), { recursive: true });
  fs.mkdirSync(path.join(uploadsDir, 'face'), { recursive: true });

  // Serve static assets from /uploads
  app.use('/uploads', express.static(uploadsDir));
  app.use('/api/uploads', express.static(uploadsDir));

  // Serve direct sub-routes as requested (/products, /recipient, /receipts, /face)
  app.use('/products', express.static(path.join(uploadsDir, 'products')));
  app.use('/api/products', express.static(path.join(uploadsDir, 'products')));

  app.use('/receipts', express.static(path.join(uploadsDir, 'receipts')));
  app.use('/recipient', express.static(path.join(uploadsDir, 'receipts')));
  app.use('/api/receipts', express.static(path.join(uploadsDir, 'receipts')));
  app.use('/api/recipient', express.static(path.join(uploadsDir, 'receipts')));

  app.use('/face', express.static(path.join(uploadsDir, 'face')));
  app.use('/api/face', express.static(path.join(uploadsDir, 'face')));

  const configuredOrigins = (process.env.FRONTEND_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const isAllowedOrigin = (origin?: string) => {
    if (!origin) return true;
    if (configuredOrigins.includes(origin)) return true;
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  };

  app.enableCors({
    origin: (origin: string | undefined, callback) => {
      callback(null, isAllowedOrigin(origin));
    },
    credentials: true,
  });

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
