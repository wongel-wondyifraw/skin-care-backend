import {
  BadRequestException,
  Controller,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { LocalStorageService } from './local-storage.service.js';

@UseGuards(JwtAuthGuard)
@Controller('upload')
export class UploadController {
  constructor(private readonly storageService: LocalStorageService) {}

  /** Upload product images (legacy /image route for admin catalog editor) */
  @Post('image')
  @UseInterceptors(
    FileInterceptor('image', {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif|heic|heif)$/i.test(file.mimetype)) {
          return cb(new BadRequestException('Only images allowed'), false);
        }
        cb(null, true);
      },
    }),
  )
  async uploadImage(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file provided');
    try {
      const result = await this.storageService.uploadFile(file, {
        folder: 'products',
      });
      return {
        url: result.secure_url,
        assetId: result.asset_id,
      };
    } catch (err) {
      // Keep specific, user-actionable messages (e.g. unsupported HEIC).
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException('Image upload failed');
    }
  }

  /** Direct /products upload route */
  @Post('products')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif|heic|heif)$/i.test(file.mimetype)) {
          return cb(new BadRequestException('Only images allowed'), false);
        }
        cb(null, true);
      },
    }),
  )
  async uploadProduct(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file provided');
    const result = await this.storageService.uploadFile(file, {
      folder: 'products',
    });
    return {
      url: result.secure_url,
      assetId: result.asset_id,
    };
  }

  /** Direct /receipts upload route */
  @Post('receipts')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif|heic|heif)$/i.test(file.mimetype)) {
          return cb(new BadRequestException('Only images allowed'), false);
        }
        cb(null, true);
      },
    }),
  )
  async uploadReceipt(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file provided');
    const result = await this.storageService.uploadFile(file, {
      folder: 'receipts',
    });
    return {
      url: result.secure_url,
      assetId: result.asset_id,
    };
  }

  /** Alias /recipient upload route */
  @Post('recipient')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif|heic|heif)$/i.test(file.mimetype)) {
          return cb(new BadRequestException('Only images allowed'), false);
        }
        cb(null, true);
      },
    }),
  )
  async uploadRecipient(@UploadedFile() file: Express.Multer.File) {
    return this.uploadReceipt(file);
  }

  /** Direct /face upload route */
  @Post('face')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024 },
      fileFilter: (_req, file, cb) => {
        if (!/^image\/(jpeg|png|webp|gif|heic|heif)$/i.test(file.mimetype)) {
          return cb(new BadRequestException('Only images allowed'), false);
        }
        cb(null, true);
      },
    }),
  )
  async uploadFace(@UploadedFile() file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file provided');
    const result = await this.storageService.uploadFile(file, {
      folder: 'face',
    });
    return {
      url: result.secure_url,
      assetId: result.asset_id,
    };
  }
}
