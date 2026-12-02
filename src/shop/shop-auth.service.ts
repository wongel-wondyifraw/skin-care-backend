import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { CustomerService } from '../customer/customer.service.js';
import type { Customer } from '../customer/customer.entity.js';
import { TelegramService } from '../telegram/telegram.service.js';
import {
  customerInitials,
  validateTelegramWebAppInitData,
} from './telegram-webapp.js';
import type { CustomerJwtPayload } from './customer-jwt.strategy.js';

/** Same fields the bot used to collect in chat — no schema changes. */
export type ShopRegistrationInput = {
  telegramId?: number;
  initData?: string;
  fullName: string;
  telegramUsername?: string | null;
  phone: string;
  address: string;
  locationLat?: number | null;
  locationLon?: number | null;
};

export const NOT_REGISTERED_MESSAGE =
  'You are not registered yet. Complete the short sign-up to start shopping.';

@Injectable()
export class ShopAuthService {
  private readonly logger = new Logger(ShopAuthService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly jwtService: JwtService,
    private readonly customerService: CustomerService,
    private readonly telegramService: TelegramService,
  ) {}

  private customerSecret() {
    return (
      this.config.get<string>('CUSTOMER_JWT_SECRET') ||
      `${this.config.get<string>('JWT_SECRET') || 'medaf'}-customer`
    );
  }

  /** Simple auth: match Telegram user id to the customers table. */
  async loginWithTelegramId(telegramIdRaw: number | string) {
    const telegramId = Number(telegramIdRaw);
    if (!Number.isFinite(telegramId) || telegramId <= 0) {
      throw new BadRequestException('A valid Telegram user id is required');
    }

    const customer = await this.customerService.findByTelegramId(telegramId);
    if (!customer) {
      // 403 tells the Mini App to show the registration wizard.
      throw new ForbiddenException(NOT_REGISTERED_MESSAGE);
    }

    return this.issueSession(customer);
  }

  /**
   * Name and @username of the Telegram account opening the Mini App,
   * fetched from Telegram by the bot (the keyboard "Register" button does
   * not pass Telegram profile data to the page).
   */
  async telegramProfile(telegramIdRaw: number | string | undefined) {
    const telegramId = Number(telegramIdRaw);
    if (!Number.isFinite(telegramId) || telegramId <= 0) {
      throw new BadRequestException('A valid Telegram user id is required');
    }
    const profile = await this.telegramService.getUserProfile(telegramId);
    if (!profile) {
      return {
        available: false,
        firstName: null,
        lastName: null,
        username: null,
      };
    }
    return { available: true, ...profile };
  }

  /**
   * Registers a customer from the Mini App wizard. When Telegram initData is
   * sent it is verified and its user id wins over any id in the body.
   * Re-registering an existing Telegram account just signs it in.
   */
  async register(input: ShopRegistrationInput) {
    let telegramId = Number(input.telegramId);
    let tgUsername: string | undefined;

    if (input.initData?.trim()) {
      const { user } = validateTelegramWebAppInitData(
        input.initData,
        this.config.get<string>('TELEGRAM_BOT_TOKEN') ?? '',
      );
      telegramId = user.id;
      tgUsername = user.username;
    }

    if (!Number.isFinite(telegramId) || telegramId <= 0) {
      throw new BadRequestException(
        'Open this page from the Medaf Telegram bot to register.',
      );
    }

    const existing = await this.customerService.findByTelegramId(telegramId);
    if (existing) return this.issueSession(existing);

    const fullName = input.fullName.trim().replace(/\s+/g, ' ');
    const phone = input.phone.trim();
    const address = input.address.trim();
    // Username is shared from the Telegram account, never typed: take it from
    // verified initData, else confirm the shared one with Telegram itself.
    const requested = (input.telegramUsername ?? '').trim().replace(/^@/, '');
    let username: string | null = tgUsername?.trim() || null;
    if (!username && requested) {
      const profile = await this.telegramService.getUserProfile(telegramId);
      // If Telegram can't be reached, keep what the wizard shared.
      username = profile ? profile.username : requested;
    }

    if (fullName.length < 2) {
      throw new BadRequestException('Please enter your full name.');
    }
    if (phone.replace(/\D/g, '').length < 7) {
      throw new BadRequestException('Please enter a valid phone number.');
    }
    if (address.length < 5) {
      throw new BadRequestException('Please enter your delivery address.');
    }
    if (username && !/^[a-zA-Z0-9_]{5,32}$/.test(username)) {
      throw new BadRequestException(
        'Telegram username must be 5–32 letters, numbers or underscores.',
      );
    }

    const hasPin =
      Number.isFinite(input.locationLat) && Number.isFinite(input.locationLon);

    const created = await this.customerService.create({
      telegramId,
      fullName,
      phone,
      address,
      skinTypeId: null,
      telegramUsername: username,
      locationLat: hasPin ? Number(input.locationLat) : null,
      locationLon: hasPin ? Number(input.locationLon) : null,
    });

    // Reload with relations so the session payload matches login.
    const customer =
      (await this.customerService.findByTelegramId(telegramId)) ?? created;

    // Swap the bot's "Register" button for "Order Now" (best effort).
    void this.telegramService
      .sendRegistrationWelcome(telegramId, customer.fullName)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Welcome message failed: ${msg}`);
      });

    return this.issueSession(customer);
  }

  private async issueSession(customer: Customer) {
    const payload: CustomerJwtPayload = {
      sub: customer.id,
      telegramId: Number(customer.telegramId),
      fullName: customer.fullName,
    };

    const accessToken = await this.jwtService.signAsync(payload, {
      secret: this.customerSecret(),
      expiresIn: '24h',
      audience: 'customer',
    });

    return {
      accessToken,
      customer: {
        id: customer.id,
        fullName: customer.fullName,
        initials: customerInitials(customer.fullName),
        telegramId: Number(customer.telegramId),
        phone: customer.phone,
        address: customer.address,
        skinType: customer.skinType
          ? { id: customer.skinType.id, name: customer.skinType.name }
          : null,
      },
    };
  }
}
