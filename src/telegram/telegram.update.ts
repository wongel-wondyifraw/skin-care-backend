import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Action, Command, Ctx, On, Start, Update } from 'nestjs-telegraf';
import { Context } from 'telegraf';
import { Message } from 'telegraf/types';
import { SkinTypeService } from '../skin-type/skin-type.service.js';
import { CustomerService } from '../customer/customer.service.js';
import { ProductService } from '../product/product.service.js';
import { CategoryService } from '../category/category.service.js';
import { OrderService } from '../order/order.service.js';
import { GeminiService } from './gemini.service.js';
import { CloudinaryService } from '../upload/cloudinary.service.js';
import { SkinAnalysisService } from '../skin-analysis/skin-analysis.service.js';
import { CustomerMessageService } from '../customer/customer-message.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { PickupLocationService } from '../pickup-location/pickup-location.service.js';
import { LocationIqService } from '../location/locationiq.service.js';
import { CartService } from '../cart/cart.service.js';
import { effectiveUnitPrice } from '../product/product-pricing.js';
import {
  AdminSessionStore,
  CatalogBrowseSessionStore,
  OrderSession,
  OrderSessionStore,
  ProfileEditSession,
  ProfileEditSessionStore,
  RegistrationSession,
  RegistrationSessionStore,
  ScanSessionStore,
} from './registration.session.js';
import {
  classifyFaceScanError,
  messageForInfraKind,
} from './face-scan-messages.js';

const CATALOG_PAGE_SIZE = 8;
const MAX_PRODUCT_CARDS = 3;

type ReplyButton = {
  text: string;
  web_app?: { url: string };
  /** Bot API 9.4+: premium emoji icon (requires the bot owner to have Premium). */
  icon_custom_emoji_id?: string;
};

/** 🛍 premium shopping-bag emoji shown on the Order Now button. */
const DEFAULT_ORDER_EMOJI_ID = '5373052667671093676';

/** Sticky submenu after tapping Products (fallback when Mini App URL is unset) */
const PRODUCTS_KEYBOARD = {
  keyboard: [
    [{ text: 'Recommended' }, { text: 'Categories' }],
    [{ text: 'Search Product' }, { text: 'Back' }],
  ],
  resize_keyboard: true,
};

@Update()
export class TelegramUpdate {
  private readonly logger = new Logger(TelegramUpdate.name);
  private readonly sessions = new RegistrationSessionStore();
  private readonly adminSessions = new AdminSessionStore();
  private readonly profileEditSessions = new ProfileEditSessionStore();
  private readonly orderSessions = new OrderSessionStore();
  private readonly catalogSessions = new CatalogBrowseSessionStore();
  private readonly scanSessions = new ScanSessionStore();
  /** Recent Telegram update_ids so webhook retries do not re-run face scan. */
  private readonly recentScanUpdateIds = new Map<number, number>();
  private static readonly SCAN_UPDATE_TTL_MS = 15 * 60 * 1000;

  constructor(
    private readonly skinTypeService: SkinTypeService,
    private readonly customerService: CustomerService,
    private readonly productService: ProductService,
    private readonly categoryService: CategoryService,
    private readonly orderService: OrderService,
    private readonly geminiService: GeminiService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly skinAnalysisService: SkinAnalysisService,
    private readonly customerMessageService: CustomerMessageService,
    private readonly config: ConfigService,
    private readonly settingsService: SettingsService,
    private readonly pickupLocationService: PickupLocationService,
    private readonly cartService: CartService,
    private readonly locationIqService: LocationIqService,
  ) {}

  private shopWebAppUrl(): string | null {
    const raw = (this.config.get<string>('SHOP_WEBAPP_URL') || '').trim();
    if (!raw) return null;
    return raw.replace(/\/+$/, '');
  }

  /**
   * Premium emoji for the Order Now button. Override with
   * TELEGRAM_ORDER_EMOJI_ID; set it to "none" to show no icon.
   */
  private orderEmojiId(): string | undefined {
    const raw = (
      this.config.get<string>('TELEGRAM_ORDER_EMOJI_ID') ?? ''
    ).trim();
    if (raw.toLowerCase() === 'none') return undefined;
    return /^\d+$/.test(raw) ? raw : DEFAULT_ORDER_EMOJI_ID;
  }

  private productsButton(telegramId?: number): ReplyButton {
    const icon = this.orderEmojiId();
    const button: ReplyButton = {
      text: 'Order Now',
      ...(icon ? { icon_custom_emoji_id: icon } : {}),
    };
    const base = this.shopWebAppUrl();
    if (!base) return button;
    if (!telegramId) {
      return { ...button, web_app: { url: base } };
    }
    const sep = base.includes('?') ? '&' : '?';
    return {
      ...button,
      web_app: { url: `${base}${sep}telegramId=${telegramId}` },
    };
  }

  /** Strip emoji / symbols so old keyboards and plain labels both match. */
  private menuKey(text: string): string {
    return text
      .replace(/\p{Extended_Pictographic}/gu, '')
      .replace(/\uFE0F|\u200D|[◀▶]/gu, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  private menuEq(text: string, ...labels: string[]): boolean {
    const key = this.menuKey(text);
    return labels.some((l) => key === this.menuKey(l));
  }

  private menuIncludes(text: string, ...labels: string[]): boolean {
    const key = this.menuKey(text);
    return labels.some((l) => key.includes(this.menuKey(l)));
  }

  /** Main user reply keyboard — Order Now opens the Mini App when configured. */
  private userKeyboard(telegramId?: number) {
    return {
      keyboard: [[this.productsButton(telegramId)]],
      resize_keyboard: true,
    };
  }

  private adminKeyboard(telegramId?: number) {
    return {
      keyboard: [
        [{ text: 'Profile' }, { text: 'Recommended' }],
        [{ text: 'Scan Face' }, this.productsButton(telegramId)],
        [{ text: 'My Orders' }],
        [{ text: 'Customers' }, { text: 'Orders' }],
        [{ text: 'Web Catalog' }, { text: 'Settings' }],
        [{ text: 'Logout' }],
      ],
      resize_keyboard: true,
    };
  }

  // ─────────────────────────────────────────────
  // /start
  // ─────────────────────────────────────────────
  @Start()
  async onStart(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    const telegramId = ctx.from!.id;
    const firstName = ctx.from?.first_name ?? 'there';

    this.logger.log(`/start from chatId=${chatId}`);

    if (this.adminSessions.isAuthenticated(chatId)) {
      await this.sendAdminMenu(ctx, 'You are already in admin mode.');
      return;
    }

    const existing = await this.customerService.findByTelegramId(telegramId);
    if (existing) {
      await ctx.reply(
        `Welcome back, ${existing.fullName}! \n\n` +
          `Welcome to Medaf Wholesale. \n` +
          `Tap "Order Now" below to browse wholesale items and place your orders!`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    this.sessions.set(chatId, { step: 'awaiting_name' });

    await ctx.reply(
      `Welcome to Medaf Wholesale, ${firstName}! \n\n` +
        `We offer quality products with wholesale bulk pricing and fast delivery.\n\n` +
        `Let's get you registered — it only takes a moment.\n\n` +
        `What is your full name?`,
    );
  }

  // ─────────────────────────────────────────────
  // /help & /support — customer service
  // ─────────────────────────────────────────────
  @Command('help')
  @Command('support')
  async onSupportCommand(@Ctx() ctx: Context) {
    const phone = await this.settingsService.getSupportPhone();
    await ctx.reply(
      `*Customer Support — Medaf Skin Care*\n\n` +
        `Need help with an order, advice, or delivery?\n` +
        `Call or message our support team: *${phone}*\n\n` +
        `We're here to assist you! `,
      {
        parse_mode: 'Markdown',
        reply_markup: this.userKeyboard(ctx.from?.id),
      },
    );
  }

  // ─────────────────────────────────────────────
  // /profile — view & edit user profile
  // ─────────────────────────────────────────────
  @Command('profile')
  async onProfileCommand(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    const telegramId = ctx.from!.id;

    // Clear any active flows so profile takes priority
    this.sessions.delete(chatId);

    const customer = await this.customerService.findByTelegramId(telegramId);
    if (!customer) {
      await ctx.reply(
        `You are not registered yet. Send /start to create your profile.`,
      );
      return;
    }

    await this.showProfileMenu(ctx, customer);
  }

  private async showProfileMenu(ctx: Context, customer: any) {
    const skinTypeName = customer.skinType?.name ?? 'Not specified';

    await ctx.reply(
      `Your Profile\n\n` +
        `Name: ${customer.fullName}\n` +
        `Phone: ${customer.phone}\n` +
        `Skin type: ${skinTypeName}\n` +
        `Address: ${customer.address}\n\n` +
        `To edit, choose a field:`,
      {
        reply_markup: {
          keyboard: [
            [{ text: 'Edit Name' }, { text: 'Edit Phone' }],
            [{ text: 'Edit Skin Type' }, { text: 'Edit Address' }],
            [{ text: 'Cancel' }],
          ],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      },
    );

    // Start profile edit session
    this.profileEditSessions.set(String(ctx.chat!.id), {
      step: 'choosing_field',
      customerId: customer.id,
    });
  }

  private async handleGetAdvice(ctx: Context, chatId: string) {
    const telegramId = ctx.from!.id;

    const customer = await this.customerService.findByTelegramId(telegramId);
    if (!customer) {
      await ctx.reply(
        `Please complete your registration first by sending /start.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    await ctx.reply(
      `Analyzing your skin type and our product catalog...\n\nThis may take a few seconds.`,
      { reply_markup: this.userKeyboard(ctx.from?.id) },
    );

    try {
      const allProducts = await this.productService.findCatalogForAdvice();

      if (allProducts.length === 0) {
        await ctx.reply(
          `Sorry, we don't have any products in our catalog yet. Please check back later!`,
          { reply_markup: this.userKeyboard(ctx.from?.id) },
        );
        return;
      }

      const userSkinType = customer.skinType?.name || null;

      // Filter: products matching user's skin type, "All", or any listed skin type
      let filteredProducts = allProducts;
      if (userSkinType && userSkinType.toLowerCase() !== 'all') {
        const target = userSkinType.toLowerCase();
        filteredProducts = allProducts.filter((p) => {
          const skins = p.skinTypes?.length
            ? p.skinTypes
            : p.skinType
              ? [p.skinType]
              : [];
          if (skins.length === 0) return true;
          return skins.some((s) => {
            const name = (s.name || 'All').toLowerCase();
            return name === target || name === 'all';
          });
        });
      }

      if (filteredProducts.length === 0) {
        await ctx.reply(
          `Unfortunately, we don't have any products specifically for ${userSkinType} skin type in our catalog yet.\n\n` +
            `Please check back later, or contact our support team for personalized recommendations!`,
          { reply_markup: this.userKeyboard(ctx.from?.id) },
        );
        return;
      }

      // All filtered products are out of stock
      const inStockProducts = filteredProducts.filter((p) => p.stock > 0);
      if (inStockProducts.length === 0) {
        const productNames = filteredProducts
          .slice(0, 5)
          .map((p) => `• ${p.name}`)
          .join('\n');
        await ctx.reply(
          `We have products for ${userSkinType || 'your'} skin type, but they are currently out of stock:\n\n` +
            `${productNames}\n\n` +
            `Please check back soon or contact us to pre-order!`,
          { reply_markup: this.userKeyboard(ctx.from?.id) },
        );
        return;
      }

      // ── Step 1: Get AI advice text ──────────────────────────────
      const { text: advice, mentionedProducts: recommendedProducts } =
        await this.geminiService.generateSkincareAdvice(
          userSkinType,
          filteredProducts,
        );

      // Send advice in chunks (Telegram 4096 char limit)
      const maxLength = 4000;
      if (advice.length <= maxLength) {
        await ctx.reply(advice);
      } else {
        const chunks: string[] = [];
        let remaining = advice;
        while (remaining.length > 0) {
          if (remaining.length <= maxLength) {
            chunks.push(remaining);
            break;
          }
          let splitAt = remaining.lastIndexOf('\n', maxLength);
          if (splitAt === -1 || splitAt < maxLength / 2) splitAt = maxLength;
          chunks.push(remaining.substring(0, splitAt));
          remaining = remaining.substring(splitAt).trim();
        }
        for (const chunk of chunks) {
          await ctx.reply(chunk);
        }
      }

      // ── Step 2: Extract which products were recommended ─────────
      // Already done inside generateSkincareAdvice — no second API call needed.

      if (recommendedProducts.length === 0) {
        await ctx.reply(
          `No specific products were matched. Browse our full catalog for more options!`,
          { reply_markup: this.userKeyboard(ctx.from?.id) },
        );
        return;
      }

      // ── Step 3: Send a photo card for each recommended product ──
      await ctx.reply(`Here are the products recommended for you:`);

      const cards = recommendedProducts.slice(0, MAX_PRODUCT_CARDS);
      for (let i = 0; i < cards.length; i++) {
        const product = cards[i];
        const price =
          product.price != null
            ? `${Number(product.price).toFixed(2)} ETB`
            : 'Price not set';

        // Caption stays short — details already appear in the advice text
        const caption = `${product.name}\n ${price}`;

        const inlineKeyboard = {
          inline_keyboard: [
            [
              {
                text: product.stock > 0 ? 'Order Now' : 'Notify Me',
                callback_data: `order_${product.id}`,
              },
            ],
          ],
        };

        await this.sendProductPhotoCard(ctx, product, caption, inlineKeyboard);

        // Brief pause so Telegram reliably accepts consecutive photo uploads
        if (i < cards.length - 1) {
          await new Promise((resolve) => setTimeout(resolve, 450));
        }
      }

      // Restore the sticky keyboard after all cards are sent
      await ctx.reply(`That's your personalized recommendation! `, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });

      this.logger.log(
        `Advice + ${recommendedProducts.length} product cards sent to ${customer.fullName} (skin type: ${userSkinType})`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Failed to generate advice for chatId=${chatId}: ${msg}`,
      );
      await ctx.reply(
        `Sorry, something went wrong while generating your skincare advice. Please try again later.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
    }
  }

  /**
   * Send a product photo reliably by downloading the image first.
   * Telegram often fails on replyWithPhoto({ url }) for 2nd+ images in a burst.
   */
  private async sendProductPhotoCard(
    ctx: Context,
    product: { id: string; name: string; image?: string | null },
    caption: string,
    replyMarkup: {
      inline_keyboard: { text: string; callback_data: string }[][];
    },
  ) {
    const imageUrl = product.image?.trim();

    if (imageUrl) {
      try {
        let buffer: Buffer | null = null;

        // Try reading directly from local storage if stored locally
        if (imageUrl.includes('/uploads/')) {
          const rel = imageUrl
            .substring(imageUrl.indexOf('/uploads/'))
            .replace(/^\/+/, '');
          const localPath = path.join(process.cwd(), rel);
          if (fs.existsSync(localPath)) {
            buffer = await fs.promises.readFile(localPath);
          }
        } else if (imageUrl.includes('/products/')) {
          const rel = imageUrl
            .substring(imageUrl.indexOf('/products/'))
            .replace(/^\/+/, '');
          const localPath = path.join(process.cwd(), 'uploads', rel);
          if (fs.existsSync(localPath)) {
            buffer = await fs.promises.readFile(localPath);
          }
        }

        if (!buffer) {
          const res = await fetch(imageUrl, {
            headers: { 'User-Agent': 'MedafSkinCareBot/1.0' },
            signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) {
            throw new Error(`Image fetch HTTP ${res.status}`);
          }
          buffer = Buffer.from(await res.arrayBuffer());
        }

        if (buffer.length === 0) {
          throw new Error('Empty image buffer');
        }

        const lower = imageUrl.toLowerCase();
        const filename = lower.includes('.png')
          ? `${product.id}.png`
          : lower.includes('.webp')
            ? `${product.id}.webp`
            : `${product.id}.jpg`;

        await ctx.replyWithPhoto(
          { source: buffer, filename },
          { caption, reply_markup: replyMarkup },
        );
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `Buffer photo failed for "${product.name}": ${msg}. Trying URL…`,
        );
      }

      try {
        await ctx.replyWithPhoto(imageUrl, {
          caption,
          reply_markup: replyMarkup,
        });
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `URL photo failed for "${product.name}": ${msg}. Falling back to text.`,
        );
      }
    } else {
      this.logger.warn(`No image URL for product "${product.name}"`);
    }

    await ctx.reply(caption, { reply_markup: replyMarkup });
  }

  private productOrderMarkup(product: { id: string; stock: number }) {
    return {
      inline_keyboard: [
        [
          {
            text: product.stock > 0 ? 'Order Now' : 'Notify Me',
            callback_data: `order_${product.id}`,
          },
        ],
      ],
    };
  }

  private truncateLabel(name: string, max = 40): string {
    const trimmed = name.trim();
    if (trimmed.length <= max) return trimmed;
    return `${trimmed.slice(0, max - 1)}…`;
  }

  private async showProductsMenu(ctx: Context, header?: string) {
    // When Mini App URL is configured, Products is a web_app button on the main
    // keyboard — this fallback is only for chats without SHOP_WEBAPP_URL.
    await ctx.reply(header ?? `Products\n\nChoose how you'd like to browse:`, {
      reply_markup: PRODUCTS_KEYBOARD,
    });
  }

  /** Bot-native order kickoff (inline Order buttons / catalog). WebApp orders do not use this. */
  private async startOrderForProduct(
    ctx: Context,
    chatId: string,
    productId: string,
  ) {
    const customer = await this.customerService.findByTelegramId(ctx.from!.id);
    if (!customer) {
      await ctx.reply(
        `Please register first with /start before placing an order.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    let product;
    try {
      product = await this.productService.findOne(productId);
    } catch {
      await ctx.reply(`Sorry, that product is no longer available.`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      return;
    }

    if (product.stock <= 0) {
      await ctx.reply(
        `Thanks! We'll notify you when "${product.name}" is back in stock.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    this.profileEditSessions.delete(chatId);
    this.catalogSessions.delete(chatId);
    this.orderSessions.set(chatId, {
      step: 'awaiting_quantity',
      productId: product.id,
      customerId: customer.id,
      cost: effectiveUnitPrice(
        Number(product.price),
        product.discountPercent,
        product.discountEndsAt,
      ),
      productName: product.name,
      maxStock: product.stock,
    });

    const qtyButtons = [
      [{ text: '1' }, { text: '2' }, { text: '3' }, { text: '4' }],
      [{ text: 'Cancel order' }],
    ];

    const unit = effectiveUnitPrice(
      Number(product.price),
      product.discountPercent,
      product.discountEndsAt,
    );
    const pct = Math.floor(Number(product.discountPercent) || 0);
    const priceLine =
      pct > 0
        ? `Sale: ${unit.toFixed(2)} ETB (−${pct}% off ${Number(product.price).toFixed(2)})\n`
        : `Unit price: ${unit.toFixed(2)} ETB\n`;

    await ctx.reply(
      `Ordering: ${product.name}\n` +
        priceLine +
        `In stock: ${product.stock}\n\n` +
        `How many would you like?\n` +
        `Tap 1–4, or type a number if you need more.`,
      {
        reply_markup: {
          keyboard: qtyButtons,
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      },
    );
  }

  private async sendProductCardById(ctx: Context, productId: string) {
    try {
      const product = await this.productService.findOne(productId);
      const price =
        product.price != null
          ? `${Number(product.price).toFixed(2)} ETB`
          : 'Price not set';
      const stockNote =
        product.stock > 0 ? `In stock (${product.stock})` : 'Out of stock';
      const caption =
        `${product.name}\n` +
        (product.brand?.trim() ? `${product.brand.trim()}\n` : '') +
        `${price}\n` +
        `${stockNote}`;

      await this.sendProductPhotoCard(
        ctx,
        product,
        caption,
        this.productOrderMarkup(product),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`sendProductCardById failed: ${msg}`);
      await ctx.reply(`Sorry, that product is no longer available.`);
    }
  }

  private async showCategoryPicker(ctx: Context) {
    const categories = await this.categoryService.findWithProducts();
    if (categories.length === 0) {
      await ctx.reply(
        `No categories with products yet. Please check back later!`,
        { reply_markup: PRODUCTS_KEYBOARD },
      );
      return;
    }

    const rows = categories.map((c) => [
      {
        text: `${this.truncateLabel(c.name, 36)}`,
        callback_data: `pcat_${c.id}_1`,
      },
    ]);

    await ctx.reply(`Pick a category:`, {
      reply_markup: { inline_keyboard: rows },
    });
  }

  private async showCategoryProductPage(
    ctx: Context,
    chatId: string,
    categoryId: string,
    page: number,
    editMessage: boolean,
  ) {
    let categoryName = 'Category';
    try {
      const cat = await this.categoryService.findOne(categoryId);
      categoryName = cat.name;
    } catch {
      /* keep default */
    }

    this.catalogSessions.set(chatId, {
      step: 'browsing',
      categoryId,
      categoryName,
    });

    const result = await this.productService.findPage({
      page,
      pageSize: CATALOG_PAGE_SIZE,
      categoryId,
      sort: 'name',
    });

    if (result.total === 0) {
      const empty = `No products in ${categoryName} yet.`;
      if (editMessage && ctx.callbackQuery) {
        await ctx.answerCbQuery(empty);
        return;
      }
      await ctx.reply(empty, { reply_markup: PRODUCTS_KEYBOARD });
      return;
    }

    const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);

    const productRows = result.items.map((p) => [
      {
        text: this.truncateLabel(p.name),
        callback_data: `pview_${p.id}`,
      },
    ]);

    const nav: { text: string; callback_data: string }[] = [];
    if (safePage > 1) {
      nav.push({
        text: 'Prev',
        callback_data: `pcat_${categoryId}_${safePage - 1}`,
      });
    }
    nav.push({
      text: `${safePage}/${totalPages}`,
      callback_data: `pcat_${categoryId}_${safePage}`,
    });
    if (safePage < totalPages) {
      nav.push({
        text: 'Next',
        callback_data: `pcat_${categoryId}_${safePage + 1}`,
      });
    }

    const markup = {
      inline_keyboard: [
        ...productRows,
        nav,
        [{ text: 'All categories', callback_data: 'pcats' }],
      ],
    };

    const text =
      `${categoryName}\n` + `Tap a product name (${result.total} total):`;

    if (editMessage && 'editMessageText' in ctx) {
      try {
        await ctx.editMessageText(text, { reply_markup: markup });
        return;
      } catch {
        /* fall through to new message */
      }
    }

    await ctx.reply(text, { reply_markup: markup });
  }

  private async showSearchProductPage(
    ctx: Context,
    chatId: string,
    query: string,
    page: number,
    editMessage: boolean,
  ) {
    const search = query.trim();
    this.catalogSessions.set(chatId, {
      step: 'browsing',
      searchQuery: search,
    });

    const result = await this.productService.findPage({
      page,
      pageSize: CATALOG_PAGE_SIZE,
      search,
      sort: 'name',
    });

    if (result.total === 0) {
      const empty = `No products matched "${search}". Try another name.`;
      if (editMessage && ctx.callbackQuery) {
        await ctx.answerCbQuery('No matches');
      }
      await ctx.reply(empty, { reply_markup: PRODUCTS_KEYBOARD });
      return;
    }

    const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);

    const productRows = result.items.map((p) => [
      {
        text: this.truncateLabel(p.name),
        callback_data: `pview_${p.id}`,
      },
    ]);

    const nav: { text: string; callback_data: string }[] = [];
    if (safePage > 1) {
      nav.push({
        text: 'Prev',
        callback_data: `psrch_${safePage - 1}`,
      });
    }
    nav.push({
      text: `${safePage}/${totalPages}`,
      callback_data: `psrch_${safePage}`,
    });
    if (safePage < totalPages) {
      nav.push({
        text: 'Next',
        callback_data: `psrch_${safePage + 1}`,
      });
    }

    const markup = {
      inline_keyboard: [
        ...productRows,
        nav,
        [{ text: 'New search', callback_data: 'psearch_new' }],
      ],
    };

    const text =
      `Results for "${search}"\n` + `Tap a product (${result.total} found):`;

    if (editMessage && 'editMessageText' in ctx) {
      try {
        await ctx.editMessageText(text, { reply_markup: markup });
        return;
      } catch {
        /* fall through */
      }
    }

    await ctx.reply(text, { reply_markup: markup });
  }

  private async startProductSearch(ctx: Context, chatId: string) {
    this.catalogSessions.set(chatId, { step: 'awaiting_search' });
    await ctx.reply(`Search products\n\nType a product name (or part of it):`, {
      reply_markup: {
        keyboard: [[{ text: 'Back' }]],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
  }

  // ─────────────────────────────────────────────
  // Catalog browse callbacks
  // ─────────────────────────────────────────────

  @Action('pcats')
  async onCatalogCategories(@Ctx() ctx: Context) {
    await ctx.answerCbQuery();
    await this.showCategoryPicker(ctx);
  }

  @Action(/^pcat_(.+)_(\d+)$/)
  async onCatalogCategoryPage(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    const data =
      ctx.callbackQuery && 'data' in ctx.callbackQuery
        ? ctx.callbackQuery.data
        : '';
    const match = /^pcat_(.+)_(\d+)$/.exec(data);
    if (!match) {
      await ctx.answerCbQuery();
      return;
    }
    await ctx.answerCbQuery();
    await this.showCategoryProductPage(
      ctx,
      chatId,
      match[1],
      Number(match[2]),
      true,
    );
  }

  @Action(/^psrch_(\d+)$/)
  async onCatalogSearchPage(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    const data =
      ctx.callbackQuery && 'data' in ctx.callbackQuery
        ? ctx.callbackQuery.data
        : '';
    const match = /^psrch_(\d+)$/.exec(data);
    const session = this.catalogSessions.get(chatId);
    if (!match || !session?.searchQuery) {
      await ctx.answerCbQuery('Search expired — start a new search.');
      return;
    }
    await ctx.answerCbQuery();
    await this.showSearchProductPage(
      ctx,
      chatId,
      session.searchQuery,
      Number(match[1]),
      true,
    );
  }

  @Action('psearch_new')
  async onCatalogSearchNew(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    await ctx.answerCbQuery();
    await this.startProductSearch(ctx, chatId);
  }

  @Action(/^pview_(.+)$/)
  async onCatalogProductView(@Ctx() ctx: Context) {
    const data =
      ctx.callbackQuery && 'data' in ctx.callbackQuery
        ? ctx.callbackQuery.data
        : '';
    const match = /^pview_(.+)$/.exec(data);
    if (!match) {
      await ctx.answerCbQuery();
      return;
    }
    await ctx.answerCbQuery();
    await this.sendProductCardById(ctx, match[1]);
  }

  // ─────────────────────────────────────────────
  // /admin — enter admin mode
  // ─────────────────────────────────────────────
  @Command('admin')
  async onAdminCommand(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);

    if (this.adminSessions.isAuthenticated(chatId)) {
      await this.sendAdminMenu(ctx, 'You are already in admin mode.');
      return;
    }

    this.sessions.delete(chatId);
    this.profileEditSessions.delete(chatId);

    this.adminSessions.set(chatId, { step: 'awaiting_password' });

    await ctx.reply(
      `Admin access requested.\n\nPlease enter the admin password:`,
      { reply_markup: { remove_keyboard: true } },
    );
  }

  // ─────────────────────────────────────────────
  // Inline: Order Now on product cards
  // ─────────────────────────────────────────────
  @Action(/^order_(.+)$/)
  async onOrderCallback(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    const data =
      ctx.callbackQuery && 'data' in ctx.callbackQuery
        ? ctx.callbackQuery.data
        : '';
    const productId = data.replace(/^order_/, '');

    await ctx.answerCbQuery();
    await this.startOrderForProduct(ctx, chatId, productId);
  }

  // ─────────────────────────────────────────────
  // Inline: Cancel a pending order
  // ─────────────────────────────────────────────
  @Action(/^cancel_order_(.+)$/)
  async onCancelOrderCallback(@Ctx() ctx: Context) {
    const data =
      ctx.callbackQuery && 'data' in ctx.callbackQuery
        ? ctx.callbackQuery.data
        : '';
    const orderId = data.replace(/^cancel_order_/, '');

    const customer = await this.customerService.findByTelegramId(ctx.from!.id);
    if (!customer) {
      await ctx.answerCbQuery('Please register first.');
      return;
    }

    try {
      const order = await this.orderService.findOne(orderId);
      if (order.customerId !== customer.id) {
        await ctx.answerCbQuery('This order is not yours.');
        return;
      }
      const cancellable = ['pending', 'awaiting_payment', 'payment_submitted'];
      if (!cancellable.includes(order.status)) {
        await ctx.answerCbQuery(`Order is already ${order.status}.`);
        return;
      }

      await this.orderService.updateStatus(orderId, 'cancelled');
      await ctx.answerCbQuery('Order cancelled');
      await ctx.reply(
        `Order cancelled.\n\n ${order.product?.name ?? 'Product'}\n` +
          `Qty: ${order.quantity}\nNo stock was changed.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Cancel order failed: ${msg}`);
      await ctx.answerCbQuery('Could not cancel this order.');
    }
  }

  // ─────────────────────────────────────────────
  // Inline: Pay remaining balance
  // ─────────────────────────────────────────────
  @Action(/^pay_remaining_(.+)$/)
  async onPayRemainingCallback(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    const data =
      ctx.callbackQuery && 'data' in ctx.callbackQuery
        ? ctx.callbackQuery.data
        : '';
    const orderId = data.replace(/^pay_remaining_/, '');

    const customer = await this.customerService.findByTelegramId(ctx.from!.id);
    if (!customer) {
      await ctx.answerCbQuery('Please register first.');
      return;
    }

    try {
      const order = await this.orderService.findOne(orderId);
      if (order.customerId !== customer.id) {
        await ctx.answerCbQuery('This order is not yours.');
        return;
      }
      const remaining = this.orderService.remainingDue(order);
      const stage = this.orderService.effectivePaymentStage(order);
      if (stage !== 'partial' || remaining <= 0.01) {
        await ctx.answerCbQuery('No remaining balance on this order.');
        return;
      }

      await ctx.answerCbQuery();
      this.orderSessions.set(chatId, {
        step: 'awaiting_balance_payment_method',
        productId: order.productId,
        customerId: customer.id,
        cost: Number(order.cost) || 0,
        productName: order.product?.name ?? 'Product',
        maxStock: 1,
        quantity: order.quantity,
        existingOrderId: order.id,
        remainingAmount: remaining,
        totalCost: this.orderService.lineTotal(order),
      });

      const paymentInfo = await this.settingsService.getPaymentInfo();
      await ctx.reply(
        `💳 *Pay remaining balance*\n\n` +
          `🛍 ${order.product?.name ?? 'Product'} × ${order.quantity}\n` +
          `⏳ Outstanding: *${remaining.toFixed(2)} ETB*\n\n` +
          `🏦 CBE: \`${paymentInfo.bankAccount.accountNumber}\`\n` +
          `📱 Telebirr: \`${paymentInfo.telebirr.phoneNumber}\`\n\n` +
          `Pay within *48 hours*, then choose how you paid:`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            keyboard: [
              [{ text: 'Paid via CBE' }, { text: 'Paid via Telebirr' }],
              [{ text: 'Cancel order' }],
            ],
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Pay remaining failed: ${msg}`);
      await ctx.answerCbQuery('Could not start payment.');
    }
  }

  private async showMyOrders(ctx: Context) {
    const customer = await this.customerService.findByTelegramId(ctx.from!.id);
    if (!customer) {
      await ctx.reply(
        `Please complete your registration first by sending /start.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    const page = await this.orderService.findPageForCustomer(customer.id, {
      page: 1,
      pageSize: 10,
    });

    if (!page.items.length) {
      await ctx.reply(`You have no orders yet.`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      return;
    }

    await ctx.reply(`*My Orders* (${page.total})`, {
      parse_mode: 'Markdown',
      reply_markup: this.userKeyboard(ctx.from?.id),
    });

    for (const order of page.items) {
      const total = this.orderService.lineTotal(order);
      const stage = this.orderService.effectivePaymentStage(order);
      const remaining = this.orderService.remainingDue(order);
      const paid =
        Number(order.amountPaid) ||
        (stage !== 'unpaid' ? Number(order.advancePaymentAmount) || 0 : 0);
      const methodLabel =
        order.paymentMethod === 'telebirr'
          ? 'Telebirr'
          : order.paymentMethod === 'bank'
            ? 'CBE'
            : '';

      let paymentLine = '';
      if (stage === 'full') {
        paymentLine = `✨ Payment: *Fully paid*${methodLabel ? ` · ${methodLabel}` : ''}`;
      } else if (stage === 'partial') {
        const paidPct =
          total > 0 ? Math.min(100, Math.round((paid / total) * 100)) : 0;
        const remPct = Math.max(0, 100 - paidPct);
        paymentLine =
          `✅ Half verified${methodLabel ? ` · ${methodLabel}` : ''}\n` +
          `💵 Paid *${paid.toFixed(2)}* / ${total.toFixed(2)} ETB (${paidPct}%)\n` +
          `⏳ Outstanding *${remaining.toFixed(2)} ETB* (${remPct}%)`;
      } else if (order.status === 'payment_submitted') {
        paymentLine = `⏳ Payment: Under review`;
      } else if (order.status === 'awaiting_payment') {
        paymentLine = `💳 Payment: Awaiting · Advance ${(Number(order.advancePaymentAmount) || 0).toFixed(2)} ETB`;
      }

      const statusLabel =
        order.status === 'confirmed' && stage === 'partial'
          ? '✅ Verified (half paid)'
          : order.status === 'confirmed' && stage === 'full'
            ? '✨ Verified (fully paid)'
            : order.status;

      const text =
        `🛍 *${order.product?.name ?? 'Product'}* × ${order.quantity}\n` +
        `Status: ${statusLabel}\n` +
        `${paymentLine}`;

      const buttons: { text: string; callback_data: string }[][] = [];
      if (stage === 'partial' && remaining > 0.01) {
        buttons.push([
          {
            text: `Pay remaining ${remaining.toFixed(2)} ETB`,
            callback_data: `pay_remaining_${order.id}`,
          },
        ]);
      }
      if (
        ['pending', 'awaiting_payment', 'payment_submitted'].includes(
          order.status,
        )
      ) {
        buttons.push([
          {
            text: 'Cancel order',
            callback_data: `cancel_order_${order.id}`,
          },
        ]);
      }

      await ctx.reply(text, {
        parse_mode: 'Markdown',
        reply_markup: buttons.length ? { inline_keyboard: buttons } : undefined,
      });
    }
  }

  // ─────────────────────────────────────────────
  // Inline: Clear Cart from 24h reminder
  // ─────────────────────────────────────────────
  @Action(/^clear_cart_(.+)$/)
  async onClearCartCallback(@Ctx() ctx: Context) {
    const data =
      ctx.callbackQuery && 'data' in ctx.callbackQuery
        ? ctx.callbackQuery.data
        : '';
    const customerId = data.replace(/^clear_cart_/, '');
    await this.cartService.clearCart(customerId);
    await ctx.answerCbQuery('Cart cleared!');
    await ctx.reply('Your cart has been cleared.', {
      reply_markup: this.userKeyboard(ctx.from?.id),
    });
  }

  // ─────────────────────────────────────────────
  // All text / contact messages
  // ─────────────────────────────────────────────
  @On('message')
  async onMessage(@Ctx() ctx: Context) {
    const chatId = String(ctx.chat!.id);
    const message = ctx.message as Message.TextMessage &
      Message.ContactMessage &
      Message.LocationMessage;
    const text = ('text' in message && message.text ? message.text : '').trim();

    // WebApp orders are created via the shop API (not sendData / web_app_data).
    // Bot-native orders continue below through the Order buttons + chat flow.

    // ── Admin password verification ──────────────────────────────
    const adminSession = this.adminSessions.get(chatId);
    if (adminSession?.step === 'awaiting_password') {
      await this.handleAdminPassword(ctx, chatId, text);
      return;
    }

    // ── Facial scan: Back / cancel MUST run before photo handling ─
    if (this.scanSessions.has(chatId)) {
      if (
        this.menuEq(text, 'Back') ||
        this.menuEq(text, 'Profile') ||
        this.menuEq(text, 'Get Advice') ||
        this.menuEq(text, 'Recommended') ||
        this.menuEq(text, 'Products') ||
        this.menuEq(text, 'My Orders')
      ) {
        this.scanSessions.delete(chatId);
        if (this.menuEq(text, 'Back')) {
          const replyMarkup = this.adminSessions.isAuthenticated(chatId)
            ? this.adminKeyboard(ctx.from?.id)
            : this.userKeyboard(ctx.from?.id);
          await ctx.reply(`Scan cancelled. Main menu:`, {
            reply_markup: replyMarkup,
          });
          return;
        }
        // Fall through so Profile / Products / etc. handlers run normally.
      } else if (this.isPhotoMessage(ctx)) {
        await this.handleScanPhoto(ctx, chatId);
        return;
      } else if (!text) {
        await ctx.reply(
          `Please send a clear face photo, or tap Back to cancel.`,
          {
            reply_markup: {
              keyboard: [[{ text: 'Back' }]],
              resize_keyboard: true,
            },
          },
        );
        return;
      } else if (!this.menuEq(text, 'Scan Face')) {
        await ctx.reply(
          `Send a photo of your face (not text), or tap Back to cancel.`,
          {
            reply_markup: {
              keyboard: [[{ text: 'Back' }]],
              resize_keyboard: true,
            },
          },
        );
        return;
      }
    }

    // ── Order payment screenshot photo ───────────────────────────
    const orderSession = this.orderSessions.get(chatId);
    if (
      orderSession &&
      (orderSession.step === 'awaiting_payment_evidence' ||
        orderSession.step === 'awaiting_balance_payment_evidence') &&
      this.isPhotoMessage(ctx)
    ) {
      await this.handleOrderPaymentPhoto(ctx, chatId, orderSession);
      return;
    }

    if (this.isPhotoMessage(ctx) && !orderSession) {
      await ctx.reply(
        `Welcome to Medaf Wholesale!\nTo browse our catalog and place your order, please tap "Order Now" below.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    // ── Order flow ───────────────────────────────────────────────
    if (orderSession) {
      await this.handleOrderFlow(ctx, chatId, orderSession, text, message);
      return;
    }

    // ── Product search query ─────────────────────────────────────
    const catalogSession = this.catalogSessions.get(chatId);
    if (catalogSession?.step === 'awaiting_search') {
      if (this.menuEq(text, 'Back') || this.menuEq(text, 'Products')) {
        this.catalogSessions.delete(chatId);
        await this.showProductsMenu(ctx);
        return;
      }
      if (!text || text.length < 2) {
        await ctx.reply(`Please type at least 2 characters to search.`);
        return;
      }
      await this.showSearchProductPage(ctx, chatId, text, 1, false);
      await ctx.reply(`Use the menu below to browse more:`, {
        reply_markup: PRODUCTS_KEYBOARD,
      });
      return;
    }

    // ── Profile edit flow ────────────────────────────────────────
    const profileSession = this.profileEditSessions.get(chatId);
    if (profileSession) {
      await this.handleProfileEditFlow(ctx, chatId, profileSession, message);
      return;
    }

    // ── " Profile" button press (always available) ─────────────
    if (this.menuEq(text, 'Profile')) {
      this.catalogSessions.delete(chatId);
      const telegramId = ctx.from!.id;
      const customer = await this.customerService.findByTelegramId(telegramId);
      if (customer) {
        await this.showProfileMenu(ctx, customer);
        return;
      }
    }

    // ── Recommended / AI Scan / Advice redirected to Order Now ───
    if (
      this.menuEq(text, 'Recommended') ||
      this.menuEq(text, 'Get Advice') ||
      this.menuEq(text, 'Scan Face')
    ) {
      this.catalogSessions.delete(chatId);
      this.scanSessions.delete(chatId);
      await ctx.reply(
        `Welcome to Medaf Wholesale!\nPlease tap "Order Now" below to browse our wholesale catalog and place your order.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    if (this.menuEq(text, 'My Orders')) {
      this.catalogSessions.delete(chatId);
      this.scanSessions.delete(chatId);
      await this.showMyOrders(ctx);
      return;
    }

    // ── Products / Order Now browse (fallback when Mini App URL is not set) ──
    if (this.menuEq(text, 'Order Now') || this.menuEq(text, 'Products')) {
      this.catalogSessions.delete(chatId);
      await this.showProductsMenu(ctx);
      return;
    }

    if (this.menuEq(text, 'Categories')) {
      this.catalogSessions.delete(chatId);
      await this.showCategoryPicker(ctx);
      return;
    }

    if (this.menuEq(text, 'Search Product')) {
      await this.startProductSearch(ctx, chatId);
      return;
    }

    if (this.menuEq(text, 'Back')) {
      this.catalogSessions.delete(chatId);
      this.scanSessions.delete(chatId);
      const replyMarkup = this.adminSessions.isAuthenticated(chatId)
        ? this.adminKeyboard(ctx.from?.id)
        : this.userKeyboard(ctx.from?.id);
      await ctx.reply(`Main menu:`, { reply_markup: replyMarkup });
      return;
    }

    // ── Admin menu button presses ────────────────────────────────
    if (this.adminSessions.isAuthenticated(chatId)) {
      await this.handleAdminMenuAction(ctx, chatId, text);
      return;
    }

    // ── Registration flow ────────────────────────────────────────
    const session = this.sessions.get(chatId);
    if (session) {
      switch (session.step) {
        case 'awaiting_name':
          await this.handleName(ctx, chatId, session, message);
          break;
        case 'awaiting_username':
          await this.handleUsername(ctx, chatId, session, message);
          break;
        case 'awaiting_phone':
          await this.handlePhone(ctx, chatId, session, message);
          break;
        case 'awaiting_skin_type':
          await this.handleSkinType(ctx, chatId, session, message);
          break;
        case 'awaiting_address':
          await this.handleAddress(ctx, chatId, session, message);
          break;
        default:
          break;
      }
      return;
    }

    if (text && !this.isKnownKeyboardLabel(text)) {
      const customer = await this.customerService.findByTelegramId(
        ctx.from!.id,
      );
      if (customer) {
        // Still log it so admins can see/answer it from the console.
        try {
          await this.customerMessageService.recordInbound(customer.id, text);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Failed to store inbound message: ${msg}`);
        }
        await ctx.reply(await this.freeTextGuidance(), {
          reply_markup: this.userKeyboard(ctx.from?.id),
        });
      } else {
        await ctx.reply(
          `Welcome to Medaf Wholesale.\n\n` +
            `Please tap /start to create your account. Once registered, ` +
            `you can browse our catalog and place orders right here in Telegram.`,
        );
      }
    }
    return;
  }

  /** Reply to free text: point customers to the shop instead of a vague "we'll reply". */
  private async freeTextGuidance(): Promise<string> {
    let support = '';
    try {
      const phone = (await this.settingsService.getSupportPhone())?.trim();
      if (phone && !/X{4,}/i.test(phone)) {
        support = `\n\nFor questions about an existing order, call us at ${phone}.`;
      }
    } catch {
      // support line is optional
    }
    return (
      `Thank you for contacting Medaf Wholesale.\n\n` +
      `To browse products and place an order, please tap the "Order Now" ` +
      `button below. You can view prices, choose options and complete ` +
      `checkout directly in Telegram.` +
      support
    );
  }

  private isPhotoMessage(ctx: Context): boolean {
    const msg = ctx.message as Message.PhotoMessage | undefined;
    return Boolean(msg && 'photo' in msg && msg.photo?.length);
  }

  private isKnownKeyboardLabel(text: string): boolean {
    return [
      'Order Now',
      'Profile',
      'Get Advice',
      'Recommended',
      'Scan Face',
      'Products',
      'Categories',
      'Search Product',
      'Back',
      'Customers',
      'Orders',
      'My Orders',
      'Web Catalog',
      'Settings',
      'Logout',
      'Cancel order',
      'Skip',
    ].includes(text);
  }

  private async startFaceScan(ctx: Context, chatId: string) {
    const customer = await this.customerService.findByTelegramId(ctx.from!.id);
    if (!customer) {
      await ctx.reply(
        `Please complete your registration first by sending /start.`,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
      return;
    }

    this.scanSessions.set(chatId, {
      step: 'awaiting_scan_photo',
      customerId: customer.id,
    });

    await ctx.reply(
      `Scan Face\n\n` +
        `Send a clear, front-facing photo of your face in good light.\n` +
        `One face only — no heavy filters.\n\n` +
        `This is not a medical diagnosis.`,
      {
        reply_markup: {
          keyboard: [[{ text: 'Back' }]],
          resize_keyboard: true,
        },
      },
    );
  }

  private pruneRecentScanUpdateIds(now = Date.now()): void {
    const cutoff = now - TelegramUpdate.SCAN_UPDATE_TTL_MS;
    for (const [id, seenAt] of this.recentScanUpdateIds) {
      if (seenAt < cutoff) this.recentScanUpdateIds.delete(id);
    }
  }

  /** True if this update was already accepted (webhook retry). */
  private markScanUpdateSeen(updateId: number | undefined): boolean {
    if (updateId == null) return false;
    this.pruneRecentScanUpdateIds();
    if (this.recentScanUpdateIds.has(updateId)) return true;
    this.recentScanUpdateIds.set(updateId, Date.now());
    return false;
  }

  private isScanJobActive(chatId: string, jobToken: number): boolean {
    const s = this.scanSessions.get(chatId);
    return !!s && s.jobToken === jobToken;
  }

  private async handleScanPhoto(ctx: Context, chatId: string) {
    const session = this.scanSessions.get(chatId);
    if (!session) return;

    const updateId = ctx.update?.update_id;
    if (this.markScanUpdateSeen(updateId)) {
      this.logger.log(
        `Ignoring duplicate face-scan update_id=${updateId} for chatId=${chatId}`,
      );
      return;
    }

    if (session.inProgress) {
      this.logger.log(
        `Face scan already in progress for chatId=${chatId}; ignoring new photo`,
      );
      return;
    }

    const msg = ctx.message as Message.PhotoMessage;
    const best = msg.photo[msg.photo.length - 1];
    const fileId = best.file_id;
    const customerId = session.customerId;
    const telegramUserId = ctx.from?.id;
    const jobToken = (session.jobToken ?? 0) + 1;
    session.inProgress = true;
    session.jobToken = jobToken;

    await ctx.reply(`Looking at your photo… this may take a few seconds.`);

    // Return from the Telegraf handler immediately so the webhook can 200
    // before Gemini/Groq finish (avoids 90s TimeoutError + Telegram retries).
    void this.runFaceScanJob({
      ctx,
      chatId,
      customerId,
      fileId,
      jobToken,
      telegramUserId,
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Unhandled face scan job error chatId=${chatId}: ${msg}`,
      );
    });
  }

  private async runFaceScanJob(opts: {
    ctx: Context;
    chatId: string;
    customerId: string;
    fileId: string;
    jobToken: number;
    telegramUserId?: number;
  }) {
    const { ctx, chatId, customerId, fileId, jobToken, telegramUserId } = opts;

    const clearInProgress = () => {
      const s = this.scanSessions.get(chatId);
      if (s && s.jobToken === jobToken) {
        s.inProgress = false;
      }
    };

    try {
      let buffer: Buffer;
      let mimeType = 'image/jpeg';
      try {
        const fileLink = await ctx.telegram.getFileLink(fileId);
        const res = await fetch(fileLink.href, {
          headers: { 'User-Agent': 'MedafSkinCareBot/1.0' },
          signal: AbortSignal.timeout(25_000),
        });
        if (!res.ok) throw new Error(`Telegram file HTTP ${res.status}`);
        buffer = Buffer.from(await res.arrayBuffer());
        if (!buffer.length) throw new Error('Empty photo');

        const path = fileLink.pathname.toLowerCase();
        mimeType = path.endsWith('.png')
          ? 'image/png'
          : path.endsWith('.webp')
            ? 'image/webp'
            : 'image/jpeg';
      } catch (dlErr) {
        const dlMsg = dlErr instanceof Error ? dlErr.message : String(dlErr);
        throw new Error(`Telegram file download failed: ${dlMsg}`);
      }

      if (!this.isScanJobActive(chatId, jobToken)) return;

      const customer = await this.customerService.findOne(customerId);
      const allProducts = await this.productService.findCatalogForAdvice();
      const userSkinType = customer.skinType?.name || null;

      let filteredProducts = allProducts;
      if (userSkinType && userSkinType.toLowerCase() !== 'all') {
        const target = userSkinType.toLowerCase();
        filteredProducts = allProducts.filter((p) => {
          const skins = p.skinTypes?.length
            ? p.skinTypes
            : p.skinType
              ? [p.skinType]
              : [];
          if (skins.length === 0) return true;
          return skins.some((s) => {
            const name = (s.name || 'All').toLowerCase();
            return name === target || name === 'all';
          });
        });
      }

      const analysis = await this.geminiService.analyzeFaceScan({
        imageBuffer: buffer,
        mimeType,
        userSkinType,
        products: filteredProducts,
      });

      if (!this.isScanJobActive(chatId, jobToken)) return;

      if (!analysis.usable) {
        clearInProgress();
        await ctx.reply(
          analysis.retryMessage ||
            `Please send a clearer front-facing photo in good light — one face, no heavy filter.`,
          {
            reply_markup: {
              keyboard: [[{ text: 'Back' }]],
              resize_keyboard: true,
            },
          },
        );
        // Keep session so they can retry a photo; Back is handled before photo.
        return;
      }

      let imageUrl = '';
      let assetId: string | null = null;
      try {
        const uploaded = await this.cloudinaryService.uploadBuffer(buffer, {
          folder: 'medaf_skincare_scans',
          filename: `scan-${customer.id}`,
        });
        imageUrl = uploaded.secure_url;
        assetId = uploaded.asset_id || uploaded.public_id;
      } catch (uploadErr) {
        const uMsg =
          uploadErr instanceof Error ? uploadErr.message : String(uploadErr);
        this.logger.warn(
          `Face scan Cloudinary upload failed (continuing with advice): ${uMsg}`,
        );
      }

      try {
        await this.skinAnalysisService.create({
          customerId: customer.id,
          imageUrl: imageUrl || 'pending',
          assetId: assetId || 'pending',
          adviceText: analysis.text,
          mentionedProductIds: analysis.mentionedProducts.map((p) => p.id),
        });
      } catch (saveErr) {
        const sMsg =
          saveErr instanceof Error ? saveErr.message : String(saveErr);
        this.logger.warn(
          `Face scan save failed (still sending advice): ${sMsg}`,
        );
      }

      if (!this.isScanJobActive(chatId, jobToken)) return;

      this.scanSessions.delete(chatId);

      const maxLength = 4000;
      if (analysis.text.length <= maxLength) {
        await ctx.reply(analysis.text);
      } else {
        let remaining = analysis.text;
        while (remaining.length > 0) {
          if (remaining.length <= maxLength) {
            await ctx.reply(remaining);
            break;
          }
          let splitAt = remaining.lastIndexOf('\n', maxLength);
          if (splitAt === -1 || splitAt < maxLength / 2) splitAt = maxLength;
          await ctx.reply(remaining.substring(0, splitAt));
          remaining = remaining.substring(splitAt).trim();
        }
      }

      if (analysis.mentionedProducts.length > 0) {
        await ctx.reply(`Suggested products from our catalog:`);
        const cards = analysis.mentionedProducts.slice(0, MAX_PRODUCT_CARDS);
        for (let i = 0; i < cards.length; i++) {
          const product = cards[i];
          const price =
            product.price != null
              ? `${Number(product.price).toFixed(2)} ETB`
              : 'Price not set';
          await this.sendProductPhotoCard(
            ctx,
            product,
            `${product.name}\n ${price}`,
            this.productOrderMarkup(product),
          );
          if (i < cards.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, 450));
          }
        }
      }

      await ctx.reply(
        `This is observational advice only — not a medical diagnosis.`,
        {
          reply_markup: this.adminSessions.isAuthenticated(chatId)
            ? this.adminKeyboard(telegramUserId)
            : this.userKeyboard(telegramUserId),
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Face scan failed for chatId=${chatId}: ${msg}`);
      if (!this.isScanJobActive(chatId, jobToken)) return;
      clearInProgress();
      const kind = classifyFaceScanError(err);
      try {
        await ctx.reply(messageForInfraKind(kind), {
          reply_markup: {
            keyboard: [[{ text: 'Back' }]],
            resize_keyboard: true,
          },
        });
      } catch (replyErr) {
        const rMsg =
          replyErr instanceof Error ? replyErr.message : String(replyErr);
        this.logger.warn(
          `Face scan error reply failed chatId=${chatId}: ${rMsg}`,
        );
      }
    }
  }

  private async handleOrderFlow(
    ctx: Context,
    chatId: string,
    session: OrderSession,
    text: string,
    message: Message.TextMessage &
      Message.ContactMessage &
      Message.LocationMessage,
  ) {
    if (this.menuEq(text, 'Cancel order')) {
      this.orderSessions.delete(chatId);
      await ctx.reply(`Order cancelled.`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      return;
    }

    // ── Step 1: Awaiting quantity ──
    if (session.step === 'awaiting_quantity') {
      const qty = Number.parseInt(text, 10);
      if (!Number.isFinite(qty) || qty < 6) {
        await ctx.reply(
          `Minimum wholesale order is 6 units per item. Please tap a quantity or type a number (6 or more).`,
          {
            reply_markup: {
              keyboard: [
                [{ text: '6' }, { text: '12' }, { text: '18' }, { text: '24' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
              one_time_keyboard: true,
            },
          },
        );
        return;
      }

      if (qty > session.maxStock) {
        await ctx.reply(
          `Only ${session.maxStock} in stock. Please choose a smaller quantity.`,
          {
            reply_markup: {
              keyboard: [
                [{ text: '6' }, { text: '12' }, { text: '18' }, { text: '24' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
              one_time_keyboard: true,
            },
          },
        );
        return;
      }

      session.quantity = qty;
      session.step = 'awaiting_fulfilment_type';
      this.orderSessions.set(chatId, session);

      const subtotal = session.cost * qty;
      await ctx.reply(
        `*Order Summary:*\n` +
          `${session.productName} × ${qty} = ${subtotal.toFixed(2)} ETB\n\n` +
          `How would you like to receive your order?`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            keyboard: [
              [{ text: 'Delivery' }, { text: 'Store Pickup' }],
              [{ text: 'Cancel order' }],
            ],
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        },
      );
      return;
    }

    // ── Step 2: Fulfilment type ──
    if (session.step === 'awaiting_fulfilment_type') {
      if (this.menuIncludes(text, 'Delivery')) {
        session.fulfilmentType = 'delivery';
        session.step = 'awaiting_delivery_address';
        this.orderSessions.set(chatId, session);
        await ctx.reply(
          `*Share your delivery location*\n\n` +
            `Tap *Share location*, then *move the pin* on the map to your exact spot (or use your current GPS).\n\n` +
            `You can also type an address and we'll place it on the map.`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              keyboard: [
                [{ text: 'Share location', request_location: true }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
              one_time_keyboard: true,
            },
          },
        );
        return;
      }

      if (
        this.menuIncludes(text, 'Pickup', 'Store Pickup') ||
        this.menuEq(text, 'Store Pickup')
      ) {
        session.fulfilmentType = 'pickup';
        session.deliveryFee = 0;
        const locations = await this.pickupLocationService.findEnabled();
        if (locations.length === 0) {
          session.pickupLocationId = undefined;
          session.pickupLocationName = 'Medaf Store';
          await this.sendPaymentPrompt(ctx, chatId, session);
          return;
        }

        session.step = 'awaiting_pickup_selection';
        this.orderSessions.set(chatId, session);

        const locButtons = locations.map((loc) => [{ text: `${loc.name}` }]);
        locButtons.push([{ text: 'Cancel order' }]);

        let locText = `*Select a pickup location:*\n\n`;
        locations.forEach((l, idx) => {
          locText += `${idx + 1}. *${l.name}*\n`;
        });
        locText += `\nTap a location below:`;

        await ctx.reply(locText, {
          parse_mode: 'Markdown',
          reply_markup: {
            keyboard: locButtons,
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        });
        return;
      }

      await ctx.reply('Please choose Delivery or Store Pickup:', {
        reply_markup: {
          keyboard: [
            [{ text: 'Delivery' }, { text: 'Store Pickup' }],
            [{ text: 'Cancel order' }],
          ],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      });
      return;
    }

    // ── Delivery: GPS location (map picker) ──
    if (
      session.step === 'awaiting_delivery_address' &&
      'location' in message &&
      message.location
    ) {
      await this.applyBotDeliveryLocation(
        ctx,
        chatId,
        session,
        message.location.latitude,
        message.location.longitude,
      );
      return;
    }

    // Legacy "use saved" / change — redirect to map share
    if (
      this.menuEq(text, 'Use Saved Address') ||
      this.menuEq(text, 'Change Address')
    ) {
      session.step = 'awaiting_delivery_address';
      this.orderSessions.set(chatId, session);
      await ctx.reply(
        `Please share your delivery location from the map.\n\n` +
          `Move the pin to the exact spot, or type an address.`,
        {
          reply_markup: {
            keyboard: [
              [{ text: 'Share location', request_location: true }],
              [{ text: 'Cancel order' }],
            ],
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        },
      );
      return;
    }

    if (session.step === 'awaiting_delivery_address') {
      const query = text.trim();
      if (query.length >= 5) {
        const suggestions = await this.locationIqService.autocomplete(query);
        const first = suggestions[0];
        if (first) {
          const lat = parseFloat(first.lat);
          const lon = parseFloat(first.lon);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            await this.applyBotDeliveryLocation(ctx, chatId, session, lat, lon);
            return;
          }
        }
      }

      await ctx.reply(
        `Couldn't place that address on the map.\n\n` +
          `Tap *Share location* and move the pin, or try a clearer address.`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            keyboard: [
              [{ text: 'Share location', request_location: true }],
              [{ text: 'Cancel order' }],
            ],
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        },
      );
      return;
    }

    // ── Pickup location selection ──
    if (session.step === 'awaiting_pickup_selection') {
      const locations = await this.pickupLocationService.findEnabled();
      const cleanText = text.replace(/^\s*/, '').trim().toLowerCase();
      const found = locations.find(
        (l) =>
          l.name.toLowerCase().includes(cleanText) ||
          cleanText.includes(l.name.toLowerCase()),
      );
      if (found) {
        session.pickupLocationId = found.id;
        session.pickupLocationName = found.name;
        this.orderSessions.set(chatId, session);

        const desc = found.description?.trim();
        await ctx.reply(`*${found.name}*` + (desc ? `\n\n${desc}` : ''), {
          parse_mode: 'Markdown',
        });

        await this.sendPaymentPrompt(ctx, chatId, session);
        return;
      }

      await ctx.reply('Please tap one of the listed pickup locations:');
      return;
    }

    // ── Step 3: Select payment method ──
    if (session.step === 'awaiting_payment_method') {
      if (text.includes('CBE') || text.includes('Bank')) {
        session.paymentMethod = 'bank';
        session.step = 'awaiting_payment_evidence';
        session.pendingPaymentPhotoUrl = undefined;
        await ctx.reply(
          'Please send a *screenshot of your payment receipt*, or reply with your *transaction number*.\n\n' +
            'If you send a photo, use *natural light* so the text is clear.\n\n' +
            'You can tap *Remove screenshot* after sending a photo if you need to change it.',
          {
            parse_mode: 'Markdown',
            reply_markup: {
              keyboard: [
                [{ text: 'Remove screenshot' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
            },
          },
        );
      } else if (text.includes('Telebirr')) {
        session.paymentMethod = 'telebirr';
        session.step = 'awaiting_payment_evidence';
        session.pendingPaymentPhotoUrl = undefined;
        await ctx.reply(
          'Please send a *screenshot of your payment receipt*, or reply with your *transaction number*.\n\n' +
            'If you send a photo, use *natural light* so the text is clear.\n\n' +
            'You can tap *Remove screenshot* after sending a photo if you need to change it.',
          {
            parse_mode: 'Markdown',
            reply_markup: {
              keyboard: [
                [{ text: 'Remove screenshot' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
            },
          },
        );
      } else {
        await ctx.reply('Please choose how you paid using the buttons below.');
      }
      return;
    }

    // ── Step 4: Payment evidence (text message) ──
    if (session.step === 'awaiting_payment_evidence') {
      if (this.menuEq(text, 'Remove screenshot') || /^remove/i.test(text)) {
        session.pendingPaymentPhotoUrl = undefined;
        this.orderSessions.set(chatId, session);
        await ctx.reply(
          'Screenshot cleared. Send a new photo or type your *transaction number*.',
          {
            parse_mode: 'Markdown',
            reply_markup: {
              keyboard: [
                [{ text: 'Remove screenshot' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
            },
          },
        );
        return;
      }

      if (
        this.menuEq(text, 'Confirm payment') &&
        session.pendingPaymentPhotoUrl
      ) {
        const method = session.paymentMethod ?? 'telebirr';
        const evidence = session.pendingPaymentPhotoUrl;
        session.pendingPaymentPhotoUrl = undefined;
        await this.completeBotOrder(ctx, chatId, session, evidence, method);
        return;
      }

      const evidence = text.trim();
      const method = session.paymentMethod ?? 'telebirr';
      await this.completeBotOrder(ctx, chatId, session, evidence, method);
      return;
    }

    // ── Remaining balance: method ──
    if (session.step === 'awaiting_balance_payment_method') {
      if (text.includes('CBE') || text.includes('Bank')) {
        session.paymentMethod = 'bank';
        session.step = 'awaiting_balance_payment_evidence';
        session.pendingPaymentPhotoUrl = undefined;
        this.orderSessions.set(chatId, session);
        await ctx.reply(
          `Pay *${(session.remainingAmount ?? 0).toFixed(2)} ETB* remaining.\n\n` +
            `Send a *screenshot* or type your *transaction number*.\n` +
            `If you send a photo, use *natural light* so the text is clear.`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              keyboard: [
                [{ text: 'Remove screenshot' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
            },
          },
        );
      } else if (text.includes('Telebirr')) {
        session.paymentMethod = 'telebirr';
        session.step = 'awaiting_balance_payment_evidence';
        session.pendingPaymentPhotoUrl = undefined;
        this.orderSessions.set(chatId, session);
        await ctx.reply(
          `Pay *${(session.remainingAmount ?? 0).toFixed(2)} ETB* remaining.\n\n` +
            `Send a *screenshot* or type your *transaction number*.\n` +
            `If you send a photo, use *natural light* so the text is clear.`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              keyboard: [
                [{ text: 'Remove screenshot' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
            },
          },
        );
      } else {
        await ctx.reply('Please choose how you paid using the buttons below.');
      }
      return;
    }

    // ── Remaining balance: evidence ──
    if (session.step === 'awaiting_balance_payment_evidence') {
      if (this.menuEq(text, 'Remove screenshot') || /^remove/i.test(text)) {
        session.pendingPaymentPhotoUrl = undefined;
        this.orderSessions.set(chatId, session);
        await ctx.reply(
          'Screenshot cleared. Send a new photo or type your *transaction number*.',
          {
            parse_mode: 'Markdown',
            reply_markup: {
              keyboard: [
                [{ text: 'Remove screenshot' }],
                [{ text: 'Cancel order' }],
              ],
              resize_keyboard: true,
            },
          },
        );
        return;
      }

      if (
        this.menuEq(text, 'Confirm payment') &&
        session.pendingPaymentPhotoUrl
      ) {
        const method = session.paymentMethod ?? 'telebirr';
        const evidence = session.pendingPaymentPhotoUrl;
        session.pendingPaymentPhotoUrl = undefined;
        await this.completeBalancePayment(
          ctx,
          chatId,
          session,
          evidence,
          method,
        );
        return;
      }

      await this.completeBalancePayment(
        ctx,
        chatId,
        session,
        text.trim(),
        session.paymentMethod ?? 'telebirr',
      );
      return;
    }
  }

  private async completeBalancePayment(
    ctx: Context,
    chatId: string,
    session: OrderSession,
    paymentEvidence: string,
    paymentMethod: string,
  ) {
    const orderId = session.existingOrderId;
    if (!orderId) {
      this.orderSessions.delete(chatId);
      await ctx.reply('Session expired. Open My Orders again.', {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      return;
    }

    try {
      const updated = await this.orderService.submitPaymentEvidence(
        orderId,
        session.customerId,
        {
          paymentMethod: paymentMethod as 'bank' | 'telebirr',
          paymentEvidence,
        },
      );
      const stage = this.orderService.effectivePaymentStage(updated);
      if (stage === 'full') {
        await ctx.reply(
          this.orderService.formatBalanceVerifiedMessage(updated),
          {
            parse_mode: 'Markdown',
            reply_markup: this.userKeyboard(ctx.from?.id),
          },
        );
      } else {
        await ctx.reply(
          `⏳ *Payment submitted*\n\nVerifying with the bank… We'll confirm shortly.`,
          {
            parse_mode: 'Markdown',
            reply_markup: this.userKeyboard(ctx.from?.id),
          },
        );
      }
      this.orderSessions.delete(chatId);
    } catch (err) {
      let msg = err instanceof Error ? err.message : String(err);
      if (
        err &&
        typeof err === 'object' &&
        'getResponse' in err &&
        typeof (err as { getResponse: () => unknown }).getResponse ===
          'function'
      ) {
        const body = (err as { getResponse: () => unknown }).getResponse();
        if (typeof body === 'string') msg = body;
        else if (body && typeof body === 'object' && 'message' in body) {
          const m = (body as { message: string | string[] }).message;
          msg = Array.isArray(m) ? m.join('') : String(m);
        }
      }
      await ctx.reply(
        `⚠️ *Payment verification failed*\n\n` +
          `📝 Reason: ${msg}\n\n` +
          `Please paste the correct transaction number or send a clearer receipt (natural light).`,
        {
          parse_mode: 'Markdown',
          reply_markup: this.userKeyboard(ctx.from?.id),
        },
      );
    }
  }

  private async applyBotDeliveryLocation(
    ctx: Context,
    chatId: string,
    session: OrderSession,
    lat: number,
    lon: number,
  ) {
    await ctx.reply(`Calculating delivery fee…`);

    const [feeRes, reverse] = await Promise.all([
      this.locationIqService.calculateDeliveryFee(lat, lon),
      this.locationIqService.reverseGeocode(lat, lon),
    ]);
    if (!feeRes.withinRadius) {
      await ctx.reply(
        `That location is outside our delivery area` +
          (feeRes.distanceKm
            ? `(${feeRes.distanceKm.toFixed(1)} km away)`
            : '') +
          `.\n\nPlease share a closer location or choose *Store Pickup*.`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            keyboard: [
              [{ text: 'Share location', request_location: true }],
              [{ text: 'Delivery' }, { text: 'Store Pickup' }],
              [{ text: 'Cancel order' }],
            ],
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        },
      );
      session.step = 'awaiting_fulfilment_type';
      this.orderSessions.set(chatId, session);
      return;
    }

    session.deliveryLat = lat;
    session.deliveryLon = lon;
    session.deliveryDistanceKm = feeRes.distanceKm;
    const isFreeDelivery = (session.quantity ?? 1) >= 12;
    session.deliveryFee = isFreeDelivery ? 0 : feeRes.fee;
    session.deliveryAddress = 'Your location';
    if (reverse?.displayName) {
      session.deliveryAddress = `Your location · ${reverse.displayName.split(',').slice(0, 2).join(',').trim()}`;
    }
    this.orderSessions.set(chatId, session);

    if (isFreeDelivery) {
      await ctx.reply(
        `*Your location*\n` +
          `🎉 Delivery fee: *0.00 ETB (FREE Wholesale Delivery — 12+ items)*\n` +
          `~${feeRes.distanceKm.toFixed(1)} km (Standard fee: ${feeRes.fee.toFixed(2)} ETB waived)`,
        { parse_mode: 'Markdown' },
      );
    } else {
      await ctx.reply(
        `*Your location*\n` +
          `Delivery fee: *${feeRes.fee.toFixed(2)} ETB*` +
          (feeRes.bandLabel ? ` (${feeRes.bandLabel})` : '') +
          `\n~${feeRes.distanceKm.toFixed(1)} km\n` +
          `💡 *Tip: Order 12 or more items to get FREE delivery!*`,
        { parse_mode: 'Markdown' },
      );
    }

    const origin = await this.settingsService.getDeliveryOrigin();
    if (origin.description?.trim()) {
      await ctx.reply(`Delivery notes:\n${origin.description.trim()}`);
    }

    await this.sendPaymentPrompt(ctx, chatId, session);
  }

  private async sendPaymentPrompt(
    ctx: Context,
    chatId: string,
    session: OrderSession,
  ) {
    const qty = session.quantity ?? 1;
    const subtotal = session.cost * qty;
    const deliveryFee = session.deliveryFee ?? 0;
    const grandTotal = subtotal + deliveryFee;
    const advance = Math.round(grandTotal * 0.5 * 100) / 100;

    session.totalCost = grandTotal;
    session.advancePaymentAmount = advance;
    session.step = 'awaiting_payment_method';
    this.orderSessions.set(chatId, session);

    const paymentInfo = await this.settingsService.getPaymentInfo();
    const bank = paymentInfo.bankAccount;
    const telebirr = paymentInfo.telebirr;
    const expMin = new Date();
    expMin.setDate(expMin.getDate() + 3);
    const expMax = new Date();
    expMax.setDate(expMax.getDate() + 5);
    const expectedDate = `3–5 days (${expMin.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })} – ${expMax.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
    })})`;

    const isPickup = session.fulfilmentType === 'pickup';
    const locationLine = isPickup
      ? `${session.pickupLocationName || 'Store pickup'}`
      : `${session.deliveryAddress || 'Your location'}`;

    const message =
      `*Order summary*\n\n` +
      `${session.productName} × ${qty}\n` +
      `${locationLine}\n` +
      `Expected: ${expectedDate}\n` +
      `Pay now (50%): *${advance.toFixed(2)} ETB*\n` +
      `_Pay within 48 hours — older receipts are rejected._\n\n` +
      `CBE: \`${bank.accountNumber}\`(${bank.accountName})\n` +
      `Telebirr: \`${telebirr.phoneNumber}\`\n\n` +
      `How did you pay?`;

    await ctx.reply(message, {
      parse_mode: 'Markdown',
      reply_markup: {
        keyboard: [
          [{ text: 'Paid via CBE' }, { text: 'Paid via Telebirr' }],
          [{ text: 'Cancel order' }],
        ],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
  }

  private async handleOrderPaymentPhoto(
    ctx: Context,
    chatId: string,
    session: OrderSession,
  ) {
    const msg = ctx.message as Message.PhotoMessage;
    const best = msg.photo[msg.photo.length - 1];

    await ctx.reply(`Uploading receipt…`);

    try {
      const fileLink = await ctx.telegram.getFileLink(best.file_id);
      let photoUrl = fileLink.href;

      try {
        const res = await fetch(fileLink.href, {
          headers: { 'User-Agent': 'MedafSkinCareBot/1.0' },
          signal: AbortSignal.timeout(20_000),
        });
        if (res.ok) {
          const buffer = Buffer.from(await res.arrayBuffer());
          const uploaded = await this.cloudinaryService.uploadBuffer(buffer, {
            folder: 'medaf_skincare_payments',
          });
          if (uploaded?.secure_url) {
            photoUrl = uploaded.secure_url;
          }
        }
      } catch (uploadErr) {
        this.logger.warn(
          `Cloudinary receipt upload fallback to Telegram link: ${uploadErr}`,
        );
      }

      const method = session.paymentMethod ?? 'bank';
      session.pendingPaymentPhotoUrl = photoUrl;
      this.orderSessions.set(chatId, session);

      await ctx.reply(
        `Screenshot received for *${method === 'telebirr' ? 'Telebirr' : 'CBE'}*.\n\n` +
          `Tap *Confirm payment* to continue, or *Remove screenshot* to send a different one / type your transaction number.`,
        {
          parse_mode: 'Markdown',
          reply_markup: {
            keyboard: [
              [{ text: 'Confirm payment' }],
              [{ text: 'Remove screenshot' }],
              [{ text: 'Cancel order' }],
            ],
            resize_keyboard: true,
          },
        },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to process payment photo: ${message}`);
      await ctx.reply(
        `Failed to process photo. Please type your transaction number instead:`,
      );
    }
  }

  private async completeBotOrder(
    ctx: Context,
    chatId: string,
    session: OrderSession,
    paymentEvidence: string,
    paymentMethod: string,
  ) {
    const deliveryDate = new Date();
    deliveryDate.setDate(deliveryDate.getDate() + 4);

    try {
      const quantity = session.quantity ?? 1;
      const deliveryFee = Number(session.deliveryFee) || 0;
      const subtotal = session.cost * quantity;
      const total =
        session.totalCost ?? Math.round((subtotal + deliveryFee) * 100) / 100;
      const advance =
        session.advancePaymentAmount ?? Math.round(total * 0.5 * 100) / 100;

      let v: Awaited<ReturnType<OrderService['verifyEvidence']>>;
      try {
        v = await this.orderService.verifyEvidence(
          paymentMethod as 'bank' | 'telebirr',
          paymentEvidence,
          advance,
          undefined,
          session.customerId,
        );
      } catch (verifyErr) {
        let msg =
          verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
        if (
          verifyErr &&
          typeof verifyErr === 'object' &&
          'getResponse' in verifyErr &&
          typeof (verifyErr as { getResponse: () => unknown }).getResponse ===
            'function'
        ) {
          const body = (
            verifyErr as { getResponse: () => unknown }
          ).getResponse();
          if (typeof body === 'string') msg = body;
          else if (body && typeof body === 'object' && 'message' in body) {
            const m = (body as { message: string | string[] }).message;
            msg = Array.isArray(m) ? m.join(' ') : String(m);
          }
        }
        await ctx.reply(
          `⚠️ *Payment verification failed*\n\n` +
            `📝 Reason: ${msg}\n` +
            `❌ No order was placed\n\n` +
            `Please pay within *48 hours* and try again with a clear receipt (natural light) or paste your transaction number.`,
          {
            parse_mode: 'Markdown',
            reply_markup: this.userKeyboard(ctx.from?.id),
          },
        );
        return;
      }

      const verifyResult = v.result;
      if (verifyResult.outcome !== 'verified') {
        const reason =
          verifyResult.failureReason ||
          `Payment could not be verified (${verifyResult.outcome}).`;
        await ctx.reply(
          `⚠️ *Payment verification failed*\n\n` +
            `📝 Reason: ${reason}\n` +
            `❌ No order was placed\n\n` +
            `Please try again with the correct method and receipt.`,
          {
            parse_mode: 'Markdown',
            reply_markup: this.userKeyboard(ctx.from?.id),
          },
        );
        return;
      }

      const paid = this.orderService.resolvePaidFromAmount(
        verifyResult.amount,
        advance,
        total,
      );

      const order = await this.orderService.create({
        customerId: session.customerId,
        productId: session.productId,
        cost: session.cost,
        quantity,
        deliveryAddress: session.deliveryAddress ?? null,
        deliveryLat: session.deliveryLat ?? null,
        deliveryLon: session.deliveryLon ?? null,
        deliveryDistanceKm: session.deliveryDistanceKm ?? null,
        status: 'confirmed',
        fulfilmentType: session.fulfilmentType ?? 'delivery',
        pickupLocationId: session.pickupLocationId ?? null,
        deliveryFee,
        expectedDeliveryDate: deliveryDate,
        advancePaymentAmount: advance,
        amountPaid: paid.amountPaid,
        paymentStage: paid.paymentStage,
        paymentMethod,
        paymentEvidence: v.extractedTxId,
        paymentSubmittedAt: new Date(),
        paymentVerifiedAt: new Date(),
        balanceVerifiedAt: paid.paymentStage === 'full' ? new Date() : null,
        verifyEtRequestId: verifyResult.requestId ?? null,
        verifyEtStatus: verifyResult.outcome,
        verifyEtRawResponse: verifyResult.rawResponse ?? null,
      });

      const supportPhone = await this.settingsService.getSupportPhone();
      const remaining = Math.max(0, total - paid.amountPaid);
      const summary = this.orderService.formatPaymentVerifiedMessage(order);

      const inlineRows: { text: string; callback_data: string }[][] = [];
      if (paid.paymentStage === 'partial' && remaining > 0.01) {
        inlineRows.push([
          {
            text: `Pay remaining ${remaining.toFixed(2)} ETB`,
            callback_data: `pay_remaining_${order.id}`,
          },
        ]);
      }
      inlineRows.push([
        {
          text: 'Cancel order',
          callback_data: `cancel_order_${order.id}`,
        },
      ]);

      await ctx.reply(summary, {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: inlineRows },
      });

      await ctx.reply(`Need help? ${supportPhone}`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      this.orderSessions.delete(chatId);
    } catch (err) {
      let msg = err instanceof Error ? err.message : String(err);
      if (
        err &&
        typeof err === 'object' &&
        'getResponse' in err &&
        typeof (err as { getResponse: () => unknown }).getResponse ===
          'function'
      ) {
        const body = (err as { getResponse: () => unknown }).getResponse();
        if (typeof body === 'string') msg = body;
        else if (body && typeof body === 'object' && 'message' in body) {
          const m = (body as { message: string | string[] }).message;
          msg = Array.isArray(m) ? m.join('') : String(m);
        }
      }
      this.logger.error(`Failed to create order: ${msg}`);
      await ctx.reply(
        `⚠️ *Payment verification failed*\n\n` +
          `📝 Reason: ${msg}\n` +
          `❌ No order was placed`,
        {
          parse_mode: 'Markdown',
          reply_markup: this.userKeyboard(ctx.from?.id),
        },
      );
    }
  }

  // ─────────────────────────────────────────────
  // Profile edit flow
  // ─────────────────────────────────────────────

  private async handleProfileEditFlow(
    ctx: Context,
    chatId: string,
    session: ProfileEditSession,
    message: Message.TextMessage &
      Message.ContactMessage &
      Message.LocationMessage,
  ) {
    const text = ('text' in message ? message.text : '').trim();

    // ── Step 1: User chooses which field to edit ──
    if (session.step === 'choosing_field') {
      if (this.menuEq(text, 'Cancel')) {
        this.profileEditSessions.delete(chatId);
        await ctx.reply(`Profile edit cancelled.`, {
          reply_markup: this.userKeyboard(ctx.from?.id),
        });
        return;
      }

      if (this.menuEq(text, 'Edit Name')) {
        session.step = 'awaiting_name';
        session.field = 'name';
        this.profileEditSessions.set(chatId, session);
        await ctx.reply(`What is your new full name?`, {
          reply_markup: { remove_keyboard: true },
        });
        return;
      }

      if (this.menuEq(text, 'Edit Phone')) {
        session.step = 'awaiting_phone';
        session.field = 'phone';
        this.profileEditSessions.set(chatId, session);
        await ctx.reply(
          `Share your new phone number.\nYou can tap the button or type it manually.`,
          {
            reply_markup: {
              keyboard: [
                [
                  {
                    text: 'Share my phone number',
                    request_contact: true,
                  },
                ],
              ],
              resize_keyboard: true,
              one_time_keyboard: true,
            },
          },
        );
        return;
      }

      if (this.menuEq(text, 'Edit Skin Type')) {
        session.step = 'awaiting_skin_type';
        session.field = 'skinType';
        this.profileEditSessions.set(chatId, session);

        const skinTypes = await this.skinTypeService.findAll();
        if (skinTypes.length === 0) {
          await ctx.reply(
            `No skin types available. Contact support to update this.`,
            { reply_markup: { remove_keyboard: true } },
          );
          this.profileEditSessions.delete(chatId);
          return;
        }

        const keyboard = skinTypes.map((st) => [{ text: st.name }]);
        await ctx.reply(`Choose your new skin type:`, {
          reply_markup: {
            keyboard,
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        });
        return;
      }

      if (this.menuEq(text, 'Edit Address')) {
        session.step = 'awaiting_address';
        session.field = 'address';
        this.profileEditSessions.set(chatId, session);
        await ctx.reply(
          `What is your new delivery location? Send us your GPS location or type your address.`,
          {
            reply_markup: {
              keyboard: [[{ text: 'Share Location', request_location: true }]],
              resize_keyboard: true,
              one_time_keyboard: true,
            },
          },
        );
        return;
      }

      await ctx.reply(`Please choose a field to edit using the buttons.`);
      return;
    }

    // ── Step 2: User provides new value ──
    switch (session.step) {
      case 'awaiting_name':
        await this.handleProfileEditName(ctx, chatId, session, message);
        break;
      case 'awaiting_phone':
        await this.handleProfileEditPhone(ctx, chatId, session, message);
        break;
      case 'awaiting_skin_type':
        await this.handleProfileEditSkinType(ctx, chatId, session, message);
        break;
      case 'awaiting_address':
        await this.handleProfileEditAddress(ctx, chatId, session, message);
        break;
      default:
        break;
    }
  }

  private async handleProfileEditName(
    ctx: Context,
    chatId: string,
    session: ProfileEditSession,
    message: Message.TextMessage,
  ) {
    const name = message.text?.trim();
    if (!name || name.length < 2) {
      await ctx.reply('Please enter a valid name (at least 2 characters).');
      return;
    }

    try {
      await this.customerService.update(session.customerId, {
        fullName: name,
      });
      this.profileEditSessions.delete(chatId);
      await ctx.reply(`Your name has been updated to: ${name}`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to update name: ${msg}`);
      await ctx.reply(`Failed to update. Please try again later.`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      this.profileEditSessions.delete(chatId);
    }
  }

  private async handleProfileEditPhone(
    ctx: Context,
    chatId: string,
    session: ProfileEditSession,
    message: Message.TextMessage & Message.ContactMessage,
  ) {
    let phone: string | undefined;

    if ('contact' in message && message.contact?.phone_number) {
      phone = message.contact.phone_number;
    } else if ('text' in message && message.text) {
      phone = message.text.trim();
    }

    if (!phone || phone.length < 7) {
      await ctx.reply('Please share a valid phone number.');
      return;
    }

    try {
      await this.customerService.update(session.customerId, { phone });
      this.profileEditSessions.delete(chatId);
      await ctx.reply(`Your phone has been updated to: ${phone}`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to update phone: ${msg}`);
      await ctx.reply(`Failed to update. Please try again later.`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      this.profileEditSessions.delete(chatId);
    }
  }

  private async handleProfileEditSkinType(
    ctx: Context,
    chatId: string,
    session: ProfileEditSession,
    message: Message.TextMessage,
  ) {
    const input = message.text?.trim();
    if (!input) {
      await ctx.reply('Please select a skin type from the options.');
      return;
    }

    const skinTypes = await this.skinTypeService.findAll();
    const match = skinTypes.find(
      (st) => st.name.toLowerCase() === input.toLowerCase(),
    );

    try {
      await this.customerService.update(session.customerId, {
        skinTypeId: match?.id ?? null,
      });
      this.profileEditSessions.delete(chatId);
      const displayName = match ? match.name : 'Not specified';
      await ctx.reply(`Your skin type has been updated to: ${displayName}`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to update skin type: ${msg}`);
      await ctx.reply(`Failed to update. Please try again later.`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      this.profileEditSessions.delete(chatId);
    }
  }

  private async handleProfileEditAddress(
    ctx: Context,
    chatId: string,
    session: ProfileEditSession,
    message: Message.TextMessage & Message.LocationMessage,
  ) {
    let address = '';
    let lat: number | undefined;
    let lon: number | undefined;

    if ('location' in message && message.location) {
      lat = message.location.latitude;
      lon = message.location.longitude;
      address = `GPS Location: ${lat}, ${lon}`;
    } else if ('text' in message && message.text) {
      address = message.text.trim();
    }

    if (!address || address.length < 5) {
      await ctx.reply(
        'Please enter a valid address (at least 5 characters) or share your location.',
      );
      return;
    }

    try {
      await this.customerService.update(session.customerId, {
        address,
        locationLat: lat ?? null,
        locationLon: lon ?? null,
      });
      this.profileEditSessions.delete(chatId);
      await ctx.reply(`Your address has been updated to: ${address}`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to update address: ${msg}`);
      await ctx.reply(`Failed to update. Please try again later.`, {
        reply_markup: this.userKeyboard(ctx.from?.id),
      });
      this.profileEditSessions.delete(chatId);
    }
  }

  // ─────────────────────────────────────────────
  // Admin helpers
  // ─────────────────────────────────────────────

  private async handleAdminPassword(
    ctx: Context,
    chatId: string,
    input: string,
  ) {
    const correctPassword = this.config.get<string>('TELEGRAM_ADMIN_PASSWORD');

    if (input !== correctPassword) {
      await ctx.reply(
        `Incorrect password. Try again or send /admin to start over.`,
      );
      return;
    }

    this.adminSessions.set(chatId, { step: 'authenticated' });
    this.logger.log(`Admin authenticated for chatId=${chatId}`);
    await this.sendAdminMenu(ctx, `Access granted. Welcome, Admin!`);
  }

  private async sendAdminMenu(ctx: Context, headerText: string) {
    await ctx.reply(
      `${headerText}\n\nUse the buttons below to manage your store:`,
      {
        reply_markup: this.adminKeyboard(ctx.from?.id),
      },
    );
  }

  private async handleAdminMenuAction(
    ctx: Context,
    chatId: string,
    text: string,
  ) {
    switch (text) {
      case 'Web Catalog':
        await ctx.reply(
          `Web Catalog\n\nManage your product catalogue via the web admin panel:\n` +
            `https://skin-care-frontend-ecru.vercel.app/admin/products`,
          { reply_markup: this.adminKeyboard(ctx.from?.id) },
        );
        break;

      case 'Customers':
        await this.handleCustomersAction(ctx);
        break;

      case 'Orders':
        await ctx.reply(
          `Orders\n\nView and manage orders in the web admin panel:\n` +
            `https://skin-care-frontend-ecru.vercel.app/admin/orders`,
          { reply_markup: this.adminKeyboard(ctx.from?.id) },
        );
        break;

      case 'Settings':
        await ctx.reply(
          `Settings\n\nManage your store settings via the web admin panel:\n` +
            `https://skin-care-frontend-ecru.vercel.app/admin/settings`,
          { reply_markup: this.adminKeyboard(ctx.from?.id) },
        );
        break;

      case 'Logout':
        this.adminSessions.delete(chatId);
        this.catalogSessions.delete(chatId);
        this.scanSessions.delete(chatId);
        await ctx.reply(`You have been logged out of admin mode.`, {
          reply_markup: this.userKeyboard(ctx.from?.id),
        });
        break;

      default:
        await this.sendAdminMenu(ctx, `Use the buttons below:`);
        break;
    }
  }

  private async handleCustomersAction(ctx: Context) {
    const { items, total } = await this.customerService.findPage({
      page: 1,
      pageSize: 20,
    });

    if (total === 0) {
      await ctx.reply(`No registered customers yet.`, {
        reply_markup: this.adminKeyboard(ctx.from?.id),
      });
      return;
    }

    const summary = items
      .map((c, i) => `${i + 1}. ${c.fullName} — ${c.phone}`)
      .join('\n');

    const note =
      total > items.length ? `\n\n...and ${total - items.length} more.` : '';

    await ctx.reply(
      `Registered Customers (${total} total)\n\n${summary}${note}`,
      { reply_markup: this.adminKeyboard(ctx.from?.id) },
    );
  }

  // ─────────────────────────────────────────────
  // Registration step handlers
  // ─────────────────────────────────────────────

  private async handleName(
    ctx: Context,
    chatId: string,
    session: RegistrationSession,
    message: Message.TextMessage,
  ) {
    const name = message.text?.trim();
    if (!name || name.length < 2) {
      await ctx.reply(
        'Please enter your full name (at least 2 characters). | ሙሉ ስሞን ያስገቡ',
      );
      return;
    }

    session.fullName = name;
    session.step = 'awaiting_username';
    this.sessions.set(chatId, session);

    const knownUsername = ctx.from?.username?.trim();
    if (knownUsername) {
      await ctx.reply(
        `Great, ${name}! \n\nPlease share your Telegram username.\n` +
          `We detected @${knownUsername} — tap the button below to use it, or type a different one.`,
        {
          reply_markup: {
            keyboard: [[{ text: `@${knownUsername}` }], [{ text: 'Skip' }]],
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        },
      );
      return;
    }

    await ctx.reply(
      `Great, ${name}! \n\nPlease share your Telegram username (e.g. @yourname).\n` +
        `Type it below, or tap Skip if you don't have one.`,
      {
        reply_markup: {
          keyboard: [[{ text: 'Skip' }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      },
    );
  }

  private async handleUsername(
    ctx: Context,
    chatId: string,
    session: RegistrationSession,
    message: Message.TextMessage,
  ) {
    const raw = message.text?.trim() ?? '';
    const lower = raw.toLowerCase();

    if (lower === 'skip' || lower === 'skip for now') {
      session.telegramUsername = null;
    } else {
      const cleaned = raw.replace(/^@/, '').trim();
      if (!/^[a-zA-Z0-9_]{5,32}$/.test(cleaned)) {
        await ctx.reply(
          'Please enter a valid Telegram username (5–32 letters, numbers, or underscores), or tap Skip.',
        );
        return;
      }
      session.telegramUsername = cleaned;
    }

    session.step = 'awaiting_phone';
    this.sessions.set(chatId, session);

    await ctx.reply(
      `Thanks! \n\nNow please share your phone number | ስልኮን ያጋሩን.\n` +
        `You can tap the button below or type it manually.`,
      {
        reply_markup: {
          keyboard: [
            [{ text: 'Share my phone number | ያጋሩ', request_contact: true }],
          ],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      },
    );
  }

  private async handlePhone(
    ctx: Context,
    chatId: string,
    session: RegistrationSession,
    message: Message.TextMessage & Message.ContactMessage,
  ) {
    let phone: string | undefined;

    if ('contact' in message && message.contact?.phone_number) {
      phone = message.contact.phone_number;
    } else if ('text' in message && message.text) {
      phone = message.text.trim();
    }

    if (!phone || phone.length < 7) {
      await ctx.reply(
        'Please share a valid phone number. | ያስገቡት ቁጥር ትክክል አይደለም በድጋሚ ይሞክሩ',
      );
      return;
    }

    session.phone = phone;
    session.skinTypeId = null;
    session.step = 'awaiting_address';
    this.sessions.set(chatId, session);

    await ctx.reply(
      `Got it! \n\nFinally, what is your delivery location? Send us your GPS location or type your address.`,
      {
        reply_markup: {
          keyboard: [[{ text: 'Share Location', request_location: true }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      },
    );
    return;
  }

  private async handleSkinType(
    ctx: Context,
    chatId: string,
    session: RegistrationSession,
    message: Message.TextMessage,
  ) {
    const input = message.text?.trim();
    if (!input) {
      await ctx.reply('Please select your skin type from the options.');
      return;
    }

    const skinTypes = await this.skinTypeService.findAll();
    const match = skinTypes.find(
      (st) => st.name.toLowerCase() === input.toLowerCase(),
    );

    session.skinTypeId = match?.id ?? null;
    session.step = 'awaiting_address';
    this.sessions.set(chatId, session);

    await ctx.reply(
      `Got it — ${match ? match.name : input} skin! \n\n` +
        `Almost done! What is your delivery location? Send us your GPS location or type your address.`,
      {
        reply_markup: {
          keyboard: [[{ text: 'Share Location', request_location: true }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      },
    );
  }

  private async handleAddress(
    ctx: Context,
    chatId: string,
    session: RegistrationSession,
    message: Message.TextMessage & Message.LocationMessage,
  ) {
    let address = '';
    let lat: number | undefined;
    let lon: number | undefined;

    if ('location' in message && message.location) {
      lat = message.location.latitude;
      lon = message.location.longitude;
      address = `GPS Location: ${lat}, ${lon}`; // Or reverse geocode if desired
    } else if ('text' in message && message.text) {
      address = message.text.trim();
    }

    if (!address || address.length < 5) {
      await ctx.reply(
        'Please enter a valid address (at least 5 characters) or share your location.',
      );
      return;
    }

    session.address = address;
    session.locationLat = lat;
    session.locationLon = lon;
    session.step = 'complete';
    this.sessions.set(chatId, session);

    try {
      await this.customerService.create({
        telegramId: ctx.from!.id,
        fullName: session.fullName!,
        phone: session.phone!,
        address: session.address,
        locationLat: session.locationLat,
        locationLon: session.locationLon,
        skinTypeId: session.skinTypeId ?? null,
        telegramUsername:
          session.telegramUsername ?? ctx.from?.username ?? null,
      });

      this.sessions.delete(chatId);

      const usernameLine = session.telegramUsername
        ? `Username: @${session.telegramUsername}\n`
        : '';

      await ctx.reply(
        `You are all set, ${session.fullName}! \n\n` +
          `Here is a summary of your registration:\n\n` +
          `Name: ${session.fullName}\n` +
          usernameLine +
          `Phone: ${session.phone}\n` +
          `Skin type: ${session.skinTypeId ? 'Saved' : 'Not specified'}\n` +
          `Address: ${address}\n\n` +
          `Welcome to the Medaf Skin Care family! We will keep you updated on ` +
          `new arrivals, offers, and skincare tips. `,
        { reply_markup: this.userKeyboard(ctx.from?.id) },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to save customer chatId=${chatId}: ${msg}`);

      await ctx.reply(
        `Sorry, something went wrong while saving your details. ` +
          `Please try again by sending /start.`,
        { reply_markup: { remove_keyboard: true } },
      );

      this.sessions.delete(chatId);
    }
  }
}
