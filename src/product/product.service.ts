import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, ILike, In, Repository } from 'typeorm';
import { reconcileAllVariantStockTotals } from './product-stock.js';
import { Product } from './product.entity';
import { ProductVariant, VariantType } from './product-variant.entity';
import { SkinType } from '../skin-type/skin-type.entity';
import { clampDiscountPercent } from './product-pricing';
import { LocalStorageService } from '../upload/local-storage.service.js';

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ProductListQuery {
  page?: number;
  pageSize?: number;
  search?: string;
  categoryId?: string;
  skinTypeId?: string;
  stock?: 'all' | 'in_stock' | 'low_stock' | 'out_of_stock';
  sort?: 'name' | 'recent';
  /** When true, only products with discountPercent > 0 */
  discounted?: boolean;
  /** Filter by product type: skincare vs general merchandise */
  productType?: 'all' | 'skincare' | 'general';
}

export type VariantInput = {
  id?: string;
  /**
   * Stock the admin form showed when it was opened. When present, only the
   * admin's change (stock - stockBase) is applied, so units reserved by
   * orders placed while the form was open are not overwritten.
   */
  stockBase?: number;
  label: string;
  variantType?: VariantType;
  colorHex?: string | null;
  image?: string | null;
  assetId?: string | null;
  priceAdjustment?: number;
  stock?: number;
  sortOrder?: number;
};

export type ProductWriteInput = {
  name?: string;
  brand?: string | null;
  description?: string;
  image?: string;
  assetId?: string;
  categoryId?: string | null;
  skinTypeId?: string | null;
  skinTypeIds?: string[];
  stock?: number;
  /** See VariantInput.stockBase — same idea for products without variants. */
  stockBase?: number;
  price?: number;
  discountPercent?: number;
  hasVariants?: boolean;
  variants?: VariantInput[];
  /** false = general merchandise (no skin types). Defaults to true. */
  isSkincare?: boolean;
};

/**
 * New stock after an admin edit. With a base (the value the form showed),
 * apply only the admin's change on top of the current stock.
 */
function applyStockEdit(
  current: number | null | undefined,
  requested: number | undefined,
  base: number | undefined,
): number {
  const next = Math.max(0, Math.floor(Number(requested) || 0));
  const baseNum = Number(base);
  if (base === undefined || base === null || !Number.isFinite(baseNum)) {
    return next;
  }
  const delta = next - Math.floor(baseNum);
  return Math.max(0, Math.floor(Number(current) || 0) + delta);
}

@Injectable()
export class ProductService implements OnModuleInit {
  private readonly logger = new Logger(ProductService.name);

  constructor(
    @InjectRepository(Product)
    private productRepository: Repository<Product>,
    @InjectRepository(SkinType)
    private skinTypeRepository: Repository<SkinType>,
    @InjectRepository(ProductVariant)
    private variantRepository: Repository<ProductVariant>,
    private dataSource: DataSource,
    private readonly storage: LocalStorageService,
  ) {}

  private imageUrlsOf(product: Product): string[] {
    return [
      product.image,
      ...(product.variants ?? []).map((v) => v.image),
    ].filter((u): u is string => Boolean(u));
  }

  /**
   * Delete locally stored images that no product or variant references any
   * more (replaced photos, removed variants, deleted products). Best-effort:
   * never blocks or fails the request.
   */
  private async cleanupUnusedImages(urls: string[]): Promise<void> {
    for (const url of new Set(urls)) {
      try {
        const [inProducts, inVariants] = await Promise.all([
          this.productRepository.count({ where: { image: url } }),
          this.variantRepository.count({ where: { image: url } }),
        ]);
        if (inProducts + inVariants === 0) {
          await this.storage.deleteProductImageByUrl(url);
        }
      } catch (err) {
        this.logger.warn(
          `Image cleanup skipped for ${url}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** Additive schema fixes for production DBs where synchronize lagged (e.g. pooler). */
  async onModuleInit() {
    try {
      await this.dataSource.query(`
        ALTER TABLE products
        ADD COLUMN IF NOT EXISTS brand character varying(120)
      `);
      await this.dataSource.query(`
        ALTER TABLE products
        ADD COLUMN IF NOT EXISTS "discountPercent" integer DEFAULT 0 NOT NULL
      `);
      await this.dataSource.query(`
        ALTER TABLE products
        ADD COLUMN IF NOT EXISTS "discountEndsAt" TIMESTAMPTZ NULL
      `);
      await this.dataSource.query(`
        ALTER TABLE products
        ADD COLUMN IF NOT EXISTS "hasVariants" boolean DEFAULT false NOT NULL
      `);
      await this.dataSource.query(`
        ALTER TABLE products
        ADD COLUMN IF NOT EXISTS "isSkincare" boolean DEFAULT true NOT NULL
      `);
      await this.clearExpiredDiscounts();
      // Periodically clear expired timed discounts (best-effort).
      setInterval(() => {
        void this.clearExpiredDiscounts();
      }, 60_000);
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS product_skin_types (
          "productId" uuid NOT NULL,
          "skinTypeId" uuid NOT NULL,
          CONSTRAINT "PK_product_skin_types" PRIMARY KEY ("productId", "skinTypeId"),
          CONSTRAINT "FK_product_skin_types_product"
            FOREIGN KEY ("productId") REFERENCES products(id) ON DELETE CASCADE ON UPDATE CASCADE,
          CONSTRAINT "FK_product_skin_types_skin"
            FOREIGN KEY ("skinTypeId") REFERENCES skins(id) ON DELETE CASCADE ON UPDATE CASCADE
        )
      `);
      await this.dataSource.query(`
        INSERT INTO product_skin_types ("productId", "skinTypeId")
        SELECT id, "skinTypeId" FROM products
        WHERE "skinTypeId" IS NOT NULL
        ON CONFLICT DO NOTHING
      `);
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS product_variants (
          "id" uuid NOT NULL DEFAULT gen_random_uuid(),
          "productId" uuid NOT NULL,
          "label" character varying(80) NOT NULL,
          "variantType" character varying(20) DEFAULT 'custom' NOT NULL,
          "colorHex" character varying(7),
          "image" text,
          "assetId" character varying,
          "priceAdjustment" numeric(10,2) DEFAULT 0 NOT NULL,
          "stock" integer DEFAULT 0 NOT NULL,
          "sortOrder" integer DEFAULT 0 NOT NULL,
          "createdAt" TIMESTAMP NOT NULL DEFAULT now(),
          CONSTRAINT "PK_product_variants" PRIMARY KEY ("id"),
          CONSTRAINT "FK_product_variants_product"
            FOREIGN KEY ("productId") REFERENCES products(id) ON DELETE CASCADE ON UPDATE CASCADE
        )
      `);
      await this.dataSource.query(`
        CREATE INDEX IF NOT EXISTS "IDX_product_variants_productId" ON product_variants ("productId")
      `);
      const repaired = await reconcileAllVariantStockTotals(this.dataSource);
      if (repaired > 0) {
        this.logger.log(
          `Re-synced stock totals with variants for ${repaired} product(s)`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Product schema ensure skipped/failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private hydrateLegacySkinTypes(product: Product): Product {
    if (
      product.isSkincare !== false &&
      (!product.skinTypes || product.skinTypes.length === 0) &&
      product.skinType
    ) {
      product.skinTypes = [product.skinType];
    }
    if (product.variants && Array.isArray(product.variants)) {
      product.variants.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
    }
    return this.applyLiveDiscount(product);
  }

  /** Zero out expired timed discounts in the response payload. */
  private applyLiveDiscount(product: Product): Product {
    if (
      product.discountEndsAt &&
      new Date(product.discountEndsAt).getTime() <= Date.now()
    ) {
      product.discountPercent = 0;
      product.discountEndsAt = null;
    }
    return product;
  }

  async clearExpiredDiscounts(): Promise<number> {
    const result = await this.productRepository
      .createQueryBuilder()
      .update(Product)
      .set({ discountPercent: 0, discountEndsAt: null })
      .where('"discountEndsAt" IS NOT NULL')
      .andWhere('"discountEndsAt" <= NOW()')
      .andWhere('"discountPercent" > 0')
      .execute();
    const n = result.affected ?? 0;
    if (n > 0) {
      this.logger.log(`Cleared ${n} expired product discount(s)`);
    }
    return n;
  }

  async findAll(): Promise<Product[]> {
    const products = await this.productRepository.find({
      relations: {
        category: true,
        skinType: true,
        skinTypes: true,
        variants: true,
      },
      order: { createdAt: 'DESC' },
    });
    return products.map((p) => this.hydrateLegacySkinTypes(p));
  }

  async findPage(query: ProductListQuery): Promise<PaginatedResult<Product>> {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(50, Math.max(1, query.pageSize ?? 12));

    const qb = this.productRepository
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.category', 'category')
      .leftJoinAndSelect('product.skinType', 'skinType')
      .leftJoinAndSelect('product.skinTypes', 'skinTypes')
      .leftJoinAndSelect('product.variants', 'variants')
      .skip((page - 1) * pageSize)
      .take(pageSize);

    const sort = query.sort === 'recent' ? 'recent' : 'name';
    if (sort === 'recent') {
      qb.orderBy('product.createdAt', 'DESC');
    } else {
      qb.orderBy('product.name', 'ASC');
    }

    const search = query.search?.trim();
    if (search) {
      qb.andWhere(
        "(LOWER(product.name) LIKE :search OR LOWER(COALESCE(product.brand, '')) LIKE :search)",
        { search: `%${search.toLowerCase()}%` },
      );
    }

    if (query.categoryId) {
      qb.andWhere('product.categoryId = :categoryId', {
        categoryId: query.categoryId,
      });
    }

    if (query.skinTypeId) {
      qb.andWhere(
        '(skinTypes.id = :skinTypeId OR product.skinTypeId = :skinTypeId)',
        { skinTypeId: query.skinTypeId },
      );
    }

    if (query.stock === 'out_of_stock') {
      qb.andWhere('product.stock = 0');
    } else if (query.stock === 'low_stock') {
      qb.andWhere('product.stock > 0 AND product.stock < 10');
    } else if (query.stock === 'in_stock') {
      qb.andWhere('product.stock > 0');
    }

    if (query.productType === 'skincare') {
      qb.andWhere('product.isSkincare = true');
    } else if (query.productType === 'general') {
      qb.andWhere('product.isSkincare = false');
    }

    if (query.discounted) {
      qb.andWhere('product.discountPercent > 0').andWhere(
        '(product.discountEndsAt IS NULL OR product.discountEndsAt > NOW())',
      );
    }

    const [items, total] = await qb.getManyAndCount();

    return {
      items: items.map((p) => this.hydrateLegacySkinTypes(p)),
      total,
      page,
      pageSize,
    };
  }

  async findCatalogForAdvice(limit = 100): Promise<Product[]> {
    const products = await this.productRepository.find({
      where: { isSkincare: true },
      relations: {
        category: true,
        skinType: true,
        skinTypes: true,
        variants: true,
      },
      order: { name: 'ASC' },
      take: Math.min(150, Math.max(1, limit)),
    });
    return products.map((p) => this.hydrateLegacySkinTypes(p));
  }

  private async findHydratedById(id: string): Promise<Product> {
    const product = await this.productRepository.findOne({
      where: { id },
      relations: {
        category: true,
        skinType: true,
        skinTypes: true,
        variants: true,
      },
    });
    if (!product) {
      throw new NotFoundException(`Product with ID ${id} not found`);
    }
    return this.hydrateLegacySkinTypes(product);
  }

  async findOne(id: string): Promise<Product> {
    return this.findHydratedById(id);
  }

  /** Resolve products by id, preserving the requested order. */
  async findByIdsOrdered(ids: string[]): Promise<Product[]> {
    if (!ids.length) return [];
    const products = await this.productRepository.find({
      where: { id: In(ids) },
      relations: {
        category: true,
        skinType: true,
        skinTypes: true,
        variants: true,
      },
    });
    const byId = new Map(
      products.map((p) => [p.id, this.hydrateLegacySkinTypes(p)]),
    );
    return ids
      .map((id) => byId.get(id))
      .filter((p): p is Product => Boolean(p));
  }

  /**
   * @param durationHours null/undefined = manual (until cleared).
   *   Positive number = expires after that many hours.
   */
  async setDiscounts(
    productIds: string[],
    discountPercent: number,
    durationHours?: number | null,
  ): Promise<{
    updated: number;
    discountPercent: number;
    discountEndsAt: Date | null;
  }> {
    if (!Array.isArray(productIds) || productIds.length === 0) {
      throw new BadRequestException('Select at least one product');
    }
    const pct = clampDiscountPercent(discountPercent);
    let discountEndsAt: Date | null = null;
    if (pct > 0 && durationHours != null) {
      const hours = Number(durationHours);
      if (!Number.isFinite(hours) || hours <= 0) {
        throw new BadRequestException(
          'durationHours must be a positive number',
        );
      }
      discountEndsAt = new Date(Date.now() + hours * 60 * 60 * 1000);
    }

    const result = await this.productRepository.update(
      { id: In(productIds) },
      { discountPercent: pct, discountEndsAt },
    );
    return {
      updated: result.affected ?? 0,
      discountPercent: pct,
      discountEndsAt,
    };
  }

  private async findOrCreateAllSkinType(): Promise<SkinType> {
    let allSkin = await this.skinTypeRepository.findOne({
      where: { name: 'All' },
    });
    if (!allSkin) {
      allSkin = this.skinTypeRepository.create({
        name: 'All',
        description: 'Suitable for all skin types',
      });
      allSkin = await this.skinTypeRepository.save(allSkin);
    }
    return allSkin;
  }

  private async resolveSkinTypes(
    input: ProductWriteInput,
  ): Promise<SkinType[]> {
    const ids = [
      ...new Set(
        (input.skinTypeIds ?? [])
          .concat(input.skinTypeId ? [input.skinTypeId] : [])
          .filter(Boolean),
      ),
    ];

    if (ids.length === 0) {
      return [await this.findOrCreateAllSkinType()];
    }

    const found = await this.skinTypeRepository.findBy({ id: In(ids) });
    if (found.length === 0) {
      return [await this.findOrCreateAllSkinType()];
    }
    return found;
  }

  private normalizeBrand(brand?: string | null): string | null {
    if (brand == null) return null;
    const trimmed = brand.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  async create(data: ProductWriteInput): Promise<Product> {
    const name = data.name?.trim();
    if (!name) {
      throw new BadRequestException('Product name is required');
    }

    const existing = await this.productRepository.findOne({
      where: { name: ILike(name) },
    });
    if (existing) {
      throw new ConflictException(
        `A product named "${existing.name}" already exists. Use Restock to add inventory instead of creating a duplicate.`,
      );
    }

    const isSkincare = data.isSkincare !== false;
    const skinTypes = isSkincare ? await this.resolveSkinTypes(data) : [];
    const hasVariants = Boolean(
      data.hasVariants && data.variants && data.variants.length > 0,
    );

    let totalStock = data.stock ?? 0;
    if (hasVariants && data.variants) {
      if (data.variants.length > 6) {
        throw new BadRequestException(
          'A product cannot have more than 6 variants',
        );
      }
      totalStock = data.variants.reduce(
        (acc, v) => acc + Math.max(0, Math.floor(Number(v.stock) || 0)),
        0,
      );
    }

    const product = this.productRepository.create({
      name,
      brand: this.normalizeBrand(data.brand ?? null),
      description: data.description,
      image: data.image,
      assetId: data.assetId,
      categoryId: data.categoryId || null,
      stock: totalStock,
      price: data.price ?? 0,
      discountPercent: clampDiscountPercent(data.discountPercent ?? 0),
      discountEndsAt: null,
      skinTypes,
      skinTypeId: skinTypes[0]?.id ?? null,
      isSkincare,
      hasVariants,
    });

    const saved = await this.productRepository.save(product);

    if (hasVariants && data.variants && data.variants.length > 0) {
      const variantEntities = data.variants.map((v, idx) =>
        this.variantRepository.create({
          productId: saved.id,
          label: v.label.trim(),
          variantType: v.variantType ?? 'custom',
          colorHex: v.colorHex ? v.colorHex.trim() : null,
          image: v.image ?? null,
          assetId: v.assetId ?? null,
          priceAdjustment: Number(v.priceAdjustment) || 0,
          stock: Math.max(0, Math.floor(Number(v.stock) || 0)),
          sortOrder: v.sortOrder ?? idx,
        }),
      );
      await this.variantRepository.save(variantEntities);
    }

    return this.findHydratedById(saved.id);
  }

  async restock(
    id: string,
    quantity: number,
    variantId?: string,
  ): Promise<Product> {
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new BadRequestException(
        'Restock quantity must be a positive number.',
      );
    }
    const product = await this.findHydratedById(id);
    const qty = Math.floor(quantity);

    if (product.hasVariants && product.variants?.length) {
      if (variantId) {
        const variant = product.variants.find((v) => v.id === variantId);
        if (!variant) {
          throw new NotFoundException(
            `Variant with ID ${variantId} not found on this product`,
          );
        }
        variant.stock = (variant.stock ?? 0) + qty;
        await this.variantRepository.save(variant);
      } else {
        if (product.variants.length === 1) {
          product.variants[0].stock = (product.variants[0].stock ?? 0) + qty;
          await this.variantRepository.save(product.variants[0]);
        } else {
          throw new BadRequestException(
            'Please specify which variant to restock.',
          );
        }
      }

      const updatedVariants = await this.variantRepository.findBy({
        productId: product.id,
      });
      product.stock = updatedVariants.reduce(
        (sum, v) => sum + (v.stock ?? 0),
        0,
      );
      await this.productRepository.save(product);
    } else {
      product.stock = (product.stock ?? 0) + qty;
      await this.productRepository.save(product);
    }

    return this.findHydratedById(id);
  }

  async update(id: string, data: ProductWriteInput): Promise<Product> {
    const product = await this.findHydratedById(id);
    const previousImages = this.imageUrlsOf(product);

    if (data.name !== undefined) {
      const name = data.name.trim();
      if (!name) throw new BadRequestException('Product name is required');
      product.name = name;
    }
    if (data.brand !== undefined) {
      product.brand = this.normalizeBrand(data.brand);
    }
    if (data.description !== undefined) product.description = data.description;
    if (data.image !== undefined) product.image = data.image;
    if (data.assetId !== undefined) product.assetId = data.assetId;
    if (data.categoryId !== undefined) {
      product.categoryId = data.categoryId || null;
    }
    if (data.price !== undefined) product.price = data.price;
    if (data.discountPercent !== undefined) {
      product.discountPercent = clampDiscountPercent(data.discountPercent);
      if (product.discountPercent <= 0) product.discountEndsAt = null;
    }

    if (data.isSkincare !== undefined) {
      product.isSkincare = data.isSkincare !== false;
    }
    if (!product.isSkincare) {
      // General merchandise never carries skin types.
      product.skinTypes = [];
      product.skinTypeId = null;
    } else if (
      data.skinTypeIds !== undefined ||
      data.skinTypeId !== undefined ||
      data.isSkincare === true
    ) {
      const skinTypes = await this.resolveSkinTypes(data);
      product.skinTypes = skinTypes;
      product.skinTypeId = skinTypes[0]?.id ?? null;
    }

    if (data.hasVariants !== undefined) {
      product.hasVariants = Boolean(data.hasVariants);
    }

    if (data.variants !== undefined) {
      if (data.variants.length > 6) {
        throw new BadRequestException(
          'A product cannot have more than 6 variants',
        );
      }

      if (data.hasVariants || data.variants.length > 0) {
        product.hasVariants = true;
        const existingVariants = await this.variantRepository.findBy({
          productId: product.id,
        });
        const incomingIds = new Set(
          data.variants.map((v) => v.id).filter(Boolean),
        );

        const toDelete = existingVariants.filter((v) => !incomingIds.has(v.id));
        if (toDelete.length > 0) {
          await this.variantRepository.remove(toDelete);
        }

        const toSave = data.variants.map((v, idx) => {
          const match = v.id
            ? existingVariants.find((ev) => ev.id === v.id)
            : null;
          if (match) {
            match.label = v.label.trim();
            match.variantType = v.variantType ?? match.variantType ?? 'custom';
            match.colorHex = v.colorHex ? v.colorHex.trim() : null;
            if (v.image !== undefined) match.image = v.image ?? null;
            if (v.assetId !== undefined) match.assetId = v.assetId ?? null;
            match.priceAdjustment = Number(v.priceAdjustment) || 0;
            match.stock = applyStockEdit(match.stock, v.stock, v.stockBase);
            match.sortOrder = v.sortOrder ?? idx;
            return match;
          }
          return this.variantRepository.create({
            productId: product.id,
            label: v.label.trim(),
            variantType: v.variantType ?? 'custom',
            colorHex: v.colorHex ? v.colorHex.trim() : null,
            image: v.image ?? null,
            assetId: v.assetId ?? null,
            priceAdjustment: Number(v.priceAdjustment) || 0,
            stock: Math.max(0, Math.floor(Number(v.stock) || 0)),
            sortOrder: v.sortOrder ?? idx,
          });
        });

        const savedVariants = await this.variantRepository.save(toSave);
        product.stock = toSave.reduce((sum, v) => sum + (v.stock ?? 0), 0);
        // `variants` cascades on save: it must hold the fresh rows, otherwise
        // the stale list loaded above overwrites these edits (and can
        // resurrect removed variants).
        product.variants = savedVariants;
      } else {
        product.hasVariants = false;
        await this.variantRepository.delete({ productId: product.id });
        product.variants = [];
        if (data.stock !== undefined) {
          product.stock = Math.max(0, Math.floor(Number(data.stock) || 0));
        }
      }
    } else if (!product.hasVariants && data.stock !== undefined) {
      product.stock = applyStockEdit(product.stock, data.stock, data.stockBase);
    }

    await this.productRepository.save(product);
    const updated = await this.findHydratedById(id);
    const stillUsed = new Set(this.imageUrlsOf(updated));
    void this.cleanupUnusedImages(
      previousImages.filter((u) => !stillUsed.has(u)),
    );
    return updated;
  }

  async remove(id: string): Promise<void> {
    const existing = await this.productRepository.findOne({
      where: { id },
      relations: { variants: true },
    });
    const result = await this.productRepository.delete(id);
    if (result.affected === 0) {
      throw new NotFoundException(`Product with ID ${id} not found`);
    }
    if (existing) void this.cleanupUnusedImages(this.imageUrlsOf(existing));
  }
}
