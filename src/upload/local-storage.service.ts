import {
  Injectable,
  BadRequestException,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface StorageUploadResult {
  asset_id: string;
  public_id: string;
  url: string;
  secure_url: string;
  bytes: number;
  format: string;
  folder: string;
  filename: string;
}

@Injectable()
export class LocalStorageService implements OnModuleInit {
  private readonly logger = new Logger(LocalStorageService.name);
  private readonly uploadsRoot = path.join(process.cwd(), 'uploads');

  constructor(private readonly configService: ConfigService) {}

  onModuleInit() {
    this.ensureDirectories();
  }

  ensureDirectories(): void {
    const subdirs = ['products', 'receipts', 'face'];
    for (const sub of subdirs) {
      const dir = path.join(this.uploadsRoot, sub);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
        this.logger.log(`Initialized upload directory: ${dir}`);
      }
    }
  }

  getBaseUrl(): string {
    const configured =
      this.configService.get<string>('BACKEND_URL') ||
      this.configService.get<string>('API_URL');
    if (configured?.trim()) {
      return configured.trim().replace(/\/+$/, '');
    }
    const port = this.configService.get<number>('PORT', 4000);
    return `http://localhost:${port}`;
  }

  resolveFolder(rawFolder?: string): 'products' | 'receipts' | 'face' {
    if (!rawFolder) return 'products';
    const lower = rawFolder.toLowerCase();
    if (lower.includes('receipt') || lower.includes('recipient')) {
      return 'receipts';
    }
    if (lower.includes('face') || lower.includes('scan')) {
      return 'face';
    }
    if (lower.includes('product')) {
      return 'products';
    }
    return 'products';
  }

  private extensionFromMimeOrName(
    mimetype?: string,
    originalname?: string,
  ): string {
    if (mimetype) {
      const lower = mimetype.toLowerCase();
      if (lower.includes('png')) return '.png';
      if (lower.includes('webp')) return '.webp';
      if (lower.includes('gif')) return '.gif';
      if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
      if (lower.includes('heic')) return '.heic';
      if (lower.includes('heif')) return '.heif';
    }
    if (originalname) {
      const ext = path.extname(originalname);
      if (ext) return ext.toLowerCase();
    }
    return '.jpg';
  }

  async uploadFile(
    file: Express.Multer.File,
    options?: { folder?: string; filename?: string },
  ): Promise<StorageUploadResult> {
    if (!file || !file.buffer) {
      throw new BadRequestException('No file provided');
    }
    return this.uploadBuffer(file.buffer, {
      folder: options?.folder,
      filename: options?.filename,
      mimeType: file.mimetype,
      originalName: file.originalname,
    });
  }

  async uploadBuffer(
    buffer: Buffer,
    options?: {
      folder?: string;
      filename?: string;
      mimeType?: string;
      originalName?: string;
    },
  ): Promise<StorageUploadResult> {
    if (!buffer || buffer.length === 0) {
      throw new BadRequestException('Empty file buffer provided');
    }

    const folder = this.resolveFolder(options?.folder);
    const targetDir = path.join(this.uploadsRoot, folder);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    // Generate unique asset ID
    const assetId = randomUUID();
    const ext = this.extensionFromMimeOrName(
      options?.mimeType,
      options?.originalName,
    );
    const filename = `${assetId}${ext}`;
    const filePath = path.join(targetDir, filename);

    await fs.promises.writeFile(filePath, buffer);

    const baseUrl = this.getBaseUrl();
    const publicUrl = `${baseUrl}/uploads/${folder}/${filename}`;

    return {
      asset_id: assetId,
      public_id: assetId,
      url: publicUrl,
      secure_url: publicUrl,
      bytes: buffer.length,
      format: ext.replace('.', ''),
      folder,
      filename,
    };
  }

  getLocalFilePath(folder: string, filename: string): string {
    return path.join(this.uploadsRoot, folder, filename);
  }

  async getFileBuffer(urlOrPath: string): Promise<Buffer | null> {
    try {
      if (!urlOrPath) return null;
      let relPath = urlOrPath;
      if (relPath.includes('/uploads/')) {
        relPath = relPath.substring(relPath.indexOf('/uploads/'));
      }
      const cleanRel = relPath.replace(/^\/+/, '');
      const fullPath = path.isAbsolute(urlOrPath)
        ? urlOrPath
        : path.join(process.cwd(), cleanRel);
      if (fs.existsSync(fullPath)) {
        return await fs.promises.readFile(fullPath);
      }
      return null;
    } catch {
      return null;
    }
  }
}
