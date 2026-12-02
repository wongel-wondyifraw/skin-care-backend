import type { ConfigService } from '@nestjs/config';

/** Bot API 9.4 reply button (premium emoji icon support). */
export type ReplyButton = {
  text: string;
  icon_custom_emoji_id?: string;
  web_app?: { url: string };
};

export type ReplyKeyboard = {
  keyboard: ReplyButton[][];
  resize_keyboard: true;
  is_persistent?: boolean;
  input_field_placeholder?: string;
};

/** Custom emoji shown on "Order Now" unless TELEGRAM_ORDER_EMOJI_ID overrides it. */
export const DEFAULT_ORDER_EMOJI_ID = '5373052667671093676';

export function shopWebAppUrl(config: ConfigService): string | null {
  const raw = (config.get<string>('SHOP_WEBAPP_URL') || '').trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, '');
}

/** TELEGRAM_ORDER_EMOJI_ID: a custom emoji id, or "none" for no icon. */
export function orderEmojiId(config: ConfigService): string | undefined {
  const raw = (config.get<string>('TELEGRAM_ORDER_EMOJI_ID') ?? '').trim();
  if (raw.toLowerCase() === 'none') return undefined;
  return /^\d+$/.test(raw) ? raw : DEFAULT_ORDER_EMOJI_ID;
}

function miniAppUrl(
  config: ConfigService,
  telegramId?: number,
  extra?: Record<string, string>,
): string | null {
  const base = shopWebAppUrl(config);
  if (!base) return null;
  const params = new URLSearchParams(extra);
  if (telegramId) params.set('telegramId', String(telegramId));
  const qs = params.toString();
  if (!qs) return base;
  return `${base}${base.includes('?') ? '&' : '?'}${qs}`;
}

/** "Order Now" — opens the shop Mini App (registered customers only). */
export function orderNowButton(
  config: ConfigService,
  telegramId?: number,
): ReplyButton {
  const icon = orderEmojiId(config);
  const url = miniAppUrl(config, telegramId);
  return {
    text: 'Order Now',
    ...(icon ? { icon_custom_emoji_id: icon } : {}),
    ...(url ? { web_app: { url } } : {}),
  };
}

/** "Register" — opens the Mini App on the registration wizard. */
export function registerButton(
  config: ConfigService,
  telegramId?: number,
): ReplyButton {
  const url = miniAppUrl(config, telegramId, { register: '1' });
  return {
    text: 'Register',
    ...(url ? { web_app: { url } } : {}),
  };
}

export function customerKeyboard(
  config: ConfigService,
  telegramId?: number,
): ReplyKeyboard {
  return {
    keyboard: [[orderNowButton(config, telegramId)]],
    resize_keyboard: true,
  };
}

/** Shown to people who have not registered yet — no "Order Now". */
export function registrationKeyboard(
  config: ConfigService,
  telegramId?: number,
): ReplyKeyboard {
  return {
    keyboard: [[registerButton(config, telegramId)]],
    resize_keyboard: true,
    is_persistent: true,
    input_field_placeholder: 'Tap Register to create your account',
  };
}

export const REGISTER_PROMPT =
  `Welcome to Medaf Wholesale.\n\n` +
  `Please create your account to view prices and place orders. ` +
  `Tap "Register" below — it takes less than a minute.`;
