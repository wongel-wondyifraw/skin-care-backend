import { Logger, Module, forwardRef } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TelegrafModule } from 'nestjs-telegraf';
import { TelegramService } from './telegram.service.js';
import { TelegramController } from './telegram.controller.js';
import { TelegramWebhookService } from './telegram-webhook.service.js';
import { TelegramUpdate } from './telegram.update.js';
import { CustomerModule } from '../customer/customer.module.js';
import { SkinTypeModule } from '../skin-type/skin-type.module.js';
import { ProductModule } from '../product/product.module.js';
import { CategoryModule } from '../category/category.module.js';
import { OrderModule } from '../order/order.module.js';
import { UploadModule } from '../upload/upload.module.js';
import { SkinAnalysisModule } from '../skin-analysis/skin-analysis.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { PickupLocationModule } from '../pickup-location/pickup-location.module.js';
import { CartModule } from '../cart/cart.module.js';
import { GeminiService } from './gemini.service.js';
import { GroqService } from './groq.service.js';
import { LocationModule } from '../location/location.module.js';

@Module({
  imports: [
    ConfigModule,
    forwardRef(() => CustomerModule),
    SkinTypeModule,
    ProductModule,
    CategoryModule,
    UploadModule,
    SkinAnalysisModule,
    forwardRef(() => OrderModule),
    SettingsModule,
    PickupLocationModule,
    CartModule,
    LocationModule,
    TelegrafModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const token = config.get<string>('TELEGRAM_BOT_TOKEN');
        if (!token) throw new Error('TELEGRAM_BOT_TOKEN is missing from .env');

        const useWebhook =
          (config.get<string>('TELEGRAM_USE_WEBHOOK') || '').toLowerCase() ===
          'true';

        const isDummyToken =
          token.startsWith('your_') || token.includes('placeholder');
        const disablePolling = useWebhook || isDummyToken;

        new Logger('TelegramModule').log(
          `Telegram mode: ${disablePolling ? (useWebhook ? 'webhook' : 'polling disabled (placeholder token)') : 'polling'}`,
        );

        return {
          token,
          // When using webhooks or placeholder token, tell Telegraf NOT to start its own polling loop.
          launchOptions: disablePolling ? false : undefined,
        };
      },
    }),
  ],
  providers: [
    TelegramService,
    TelegramWebhookService,
    TelegramUpdate,
    GeminiService,
    GroqService,
  ],
  controllers: [TelegramController],
  exports: [TelegramService, TelegramWebhookService, GeminiService],
})
export class TelegramModule {}
