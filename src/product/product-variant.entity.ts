import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { Product } from './product.entity.js';

export type VariantType =
  'color' | 'size' | 'shade' | 'scent' | 'type' | 'custom';

@Entity('product_variants')
export class ProductVariant {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column()
  productId: string;

  @ManyToOne(() => Product, (product) => product.variants, {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'productId' })
  product: Product;

  /** Display label — e.g. "Rose Pink", "50ml", "Lavender" */
  @Column({ type: 'varchar', length: 80 })
  label: string;

  /** UI rendering category */
  @Column({
    type: 'varchar',
    length: 20,
    default: 'custom',
  })
  variantType: VariantType;

  /** For color/shade variants — hex code for swatch display */
  @Column({ type: 'varchar', length: 7, nullable: true })
  colorHex: string | null;

  /** Optional per-variant image URL */
  @Column({ type: 'text', nullable: true })
  image: string | null;

  @Column({ type: 'varchar', nullable: true })
  assetId: string | null;

  /** +/- adjustment from base product price. 0 = same price */
  @Column({ type: 'decimal', precision: 10, scale: 2, default: 0 })
  priceAdjustment: number;

  /** Per-variant stock */
  @Column({ type: 'int', default: 0 })
  stock: number;

  /** Display order (0-5) */
  @Column({ type: 'int', default: 0 })
  sortOrder: number;

  @CreateDateColumn()
  createdAt: Date;
}
