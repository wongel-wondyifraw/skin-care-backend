import { Injectable } from '@nestjs/common';
import { LocalStorageService } from './local-storage.service.js';

/**
 * CloudinaryService now delegates to LocalStorageService.
 * Files are stored locally in the /uploads folder (products, receipts, face)
 * and tagged with unique asset IDs linked to the database.
 */
@Injectable()
export class CloudinaryService extends LocalStorageService {}
