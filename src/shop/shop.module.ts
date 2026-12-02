import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { CustomerModule } from '../customer/customer.module.js';
import { ProductModule } from '../product/product.module.js';
import { CategoryModule } from '../category/category.module.js';
import { SkinTypeModule } from '../skin-type/skin-type.module.js';
import { OrderModule } from '../order/order.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { CartModule } from '../cart/cart.module.js';
import { UploadModule } from '../upload/upload.module.js';
import { LocationModule } from '../location/location.module.js';
import { PickupLocationModule } from '../pickup-location/pickup-location.module.js';
import { TelegramModule } from '../telegram/telegram.module.js';
import { ShopController } from './shop.controller.js';
import { ShopAuthService } from './shop-auth.service.js';
import { CustomerJwtStrategy } from './customer-jwt.strategy.js';
import { CustomerJwtAuthGuard } from './customer-jwt-auth.guard.js';

@Module({
  imports: [
    ConfigModule,
    PassportModule,
    CustomerModule,
    ProductModule,
    CategoryModule,
    SkinTypeModule,
    OrderModule,
    SettingsModule,
    CartModule,
    PickupLocationModule,
    UploadModule,
    LocationModule,
    forwardRef(() => TelegramModule),
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret:
          config.get<string>('CUSTOMER_JWT_SECRET') ||
          `${config.get<string>('JWT_SECRET') || 'medaf'}-customer`,
      }),
    }),
  ],
  controllers: [ShopController],
  providers: [ShopAuthService, CustomerJwtStrategy, CustomerJwtAuthGuard],
  exports: [CustomerJwtAuthGuard],
})
export class ShopModule {}
