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
