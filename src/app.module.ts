import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import {
  DB_ENTITIES,
  buildTypeOrmOptions,
  createDataSource,
} from './database/database.config.js';
import { AdminUserModule } from './admin-user/admin-user.module.js';
import { AuthModule } from './auth/auth.module.js';
import { SeedModule } from './seed/seed.module.js';
import { SkinTypeModule } from './skin-type/skin-type.module.js';
import { CategoryModule } from './category/category.module.js';
import { ProductModule } from './product/product.module.js';
import { UploadModule } from './upload/upload.module.js';
import { TelegramModule } from './telegram/telegram.module.js';
import { CustomerModule } from './customer/customer.module.js';
import { SkinAnalysisModule } from './skin-analysis/skin-analysis.module.js';
import { OrderModule } from './order/order.module.js';
import { ShopModule } from './shop/shop.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { NotificationModule } from './notification/notification.module.js';
import { CartModule } from './cart/cart.module.js';
import { PickupLocationModule } from './pickup-location/pickup-location.module.js';
import { PaymentModule } from './payment/payment.module.js';
import { LocationModule } from './location/location.module.js';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    ConfigModule.forRoot({ isGlobal: true }),
    TypeOrmModule.forFeature(DB_ENTITIES),

    // Postgres connection: Supabase (DATABASE_URL) or cPanel (DB_* fields).
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: buildTypeOrmOptions,
      // Ensures gen_random_uuid() exists (PostgreSQL 10–12) before syncing.
      dataSourceFactory: createDataSource,
    }),

    AdminUserModule,
    AuthModule,
    SeedModule,
    SkinTypeModule,
    CategoryModule,
    ProductModule,
    UploadModule,
    TelegramModule,
    CustomerModule,
    SkinAnalysisModule,
    OrderModule,
    ShopModule,
    SettingsModule,
    NotificationModule,
    CartModule,
    PickupLocationModule,
    PaymentModule,
    LocationModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
