import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectBot } from 'nestjs-telegraf';
import { Telegraf } from 'telegraf';
import { customerKeyboard } from './shop-keyboards.js';

/**
 * Thin wrapper around bot.telegram.sendMessage().
 * Use this from other modules (e.g. order notifications) to push a
 * message to a known chat ID without going through the webhook flow.
 */
@Injectable()
export class TelegramService {
  private readonly logger = new Logger(TelegramService.name);

  constructor(
    @InjectBot() private readonly bot: Telegraf,
    private readonly config: ConfigService,
  ) {}

  /**
   * Public profile of a Telegram user who has started the bot (name and
   * @username), read straight from Telegram so it can't be faked.
   * Returns null when Telegram can't be reached or the user is unknown.
   */
  async getUserProfile(telegramId: number): Promise<{
    firstName: string | null;
    lastName: string | null;
    username: string | null;
  } | null> {
    try {
      const chat = await this.bot.telegram.getChat(telegramId);
      if (chat.type !== 'private') return null;
      return {
        firstName: chat.first_name ?? null,
        lastName: chat.last_name ?? null,
        username: chat.username ?? null,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`getChat failed for ${telegramId}: ${message}`);
      return null;
    }
  }

  /**
   * After a customer registers in the Mini App, swap the bot's bottom
   * "Register" button for "Order Now" with a short confirmation.
   */
  async sendRegistrationWelcome(
    telegramId: number,
    fullName: string,
  ): Promise<boolean> {
    const firstName = fullName.trim().split(/\s+/)[0] || fullName;
    const keyboard = customerKeyboard(this.config, telegramId);
    return this.sendMessageSafe(
      String(telegramId),
      `Welcome aboard, ${firstName}! Your Medaf Wholesale account is ready.\n\n` +
        `Tap "Order Now" below any time to browse the catalog and place orders.`,
      { reply_markup: keyboard },
    );
  }

  async sendMessage(
    chatId: string,
    text: string,
    extra?: Parameters<Telegraf['telegram']['sendMessage']>[2],
  ): Promise<void> {
    try {
      await this.bot.telegram.sendMessage(chatId, text, extra);
      this.logger.log(`Message sent to chatId=${chatId}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to send message to chatId=${chatId}: ${message}`,
      );
      throw new BadRequestException(`Telegram send failed: ${message}`);
    }
  }

  /** Best-effort notify — logs failures and does not throw. */
  async sendMessageSafe(
    chatId: string,
    text: string,
    extra?: Parameters<Telegraf['telegram']['sendMessage']>[2],
  ): Promise<boolean> {
    try {
      await this.bot.telegram.sendMessage(chatId, text, extra);
      this.logger.log(`Message sent to chatId=${chatId}`);
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to send message to chatId=${chatId}: ${message}`,
      );
      return false;
    }
  }
}
