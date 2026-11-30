import { Module } from '@nestjs/common';
import { UploadController } from './upload.controller.js';
import { LocalStorageService } from './local-storage.service.js';
import { CloudinaryService } from './cloudinary.service.js';

@Module({
  controllers: [UploadController],
  providers: [LocalStorageService, CloudinaryService],
  exports: [LocalStorageService, CloudinaryService],
})
export class UploadModule {}
