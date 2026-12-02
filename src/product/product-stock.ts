import type { DataSource, EntityManager } from 'typeorm';

/**
 * For products with options, the product's `stock` is always the sum of its
 * variants' stock. Recompute it from the variants instead of adjusting both
 * numbers separately, so they can never drift apart.
 * No-op for products without variants.
 */
export async function syncVariantStockTotal(
  db: EntityManager | DataSource,
  productId: string,
): Promise<void> {
  await db.query(
    `UPDATE products
        SET stock = s.total
       FROM (SELECT COALESCE(SUM(stock), 0)::int AS total
               FROM product_variants
              WHERE "productId" = $1) s
      WHERE products.id = $1
        AND EXISTS (SELECT 1 FROM product_variants WHERE "productId" = $1)`,
    [productId],
  );
}

/** Repairs every product whose total no longer matches its variants. */
export async function reconcileAllVariantStockTotals(
  db: EntityManager | DataSource,
): Promise<number> {
  const rows: unknown = await db.query(
    `UPDATE products p
        SET stock = s.total
       FROM (SELECT "productId", COALESCE(SUM(stock), 0)::int AS total
               FROM product_variants
              GROUP BY "productId") s
      WHERE s."productId" = p.id
        AND p.stock <> s.total
     RETURNING p.id`,
  );
  // pg returns [rows, count] for UPDATE … RETURNING via TypeORM
  if (Array.isArray(rows)) {
    const first: unknown = rows[0];
    return Array.isArray(first) ? first.length : rows.length;
  }
  return 0;
}
