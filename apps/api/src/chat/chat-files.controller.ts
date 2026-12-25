import {
  Controller,
  HttpStatus,
  Inject,
  Logger,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ErrorCode, MAX_UPLOAD_BYTES } from '@cms/shared';
import { AuditService } from '../audit/audit.service';
import {
  PRESIGN_TTL_SECONDS,
  STORAGE,
  domainError,
  storageKeyFor,
  validateUpload,
} from '../storage/storage';
import type { ObjectStorage } from '../storage/storage';
import { ChatTokenGuard } from './chat.controller';
import type { ChatPrincipal } from './chat.controller';

/**
 * Chat file upload (Phase 3, Task 9, ADR-0008): multipart POST -> validate
 * content type/size -> mint an unguessable key (chat/<userId>/<uuid>.<ext>,
 * no PHI by design) -> presigned PUT for the client to upload to directly.
 * The app never proxies file bytes. Guards: staff SA/BA/REC or patient
 * (DOC 403) via Task 8's ChatTokenGuard, which already dispatches by portal
 * type and rejects doctors.
 *
 * The file is buffered by a small inline multer storage engine (the same
 * shape multer's own memoryStorage uses). It is inlined rather than
 * `import { memoryStorage } from 'multer'` because multer ships only as a
 * transitive dependency of @nestjs/platform-express, without type
 * declarations — this task adds no new dependencies.
 */

/** The only multer storage-engine methods the interceptor calls. */
interface MemoryStorageEngine {
  _handleFile(
    _req: unknown,
    file: { stream: NodeJS.ReadableStream },
    cb: (err: Error | null, info?: { buffer: Buffer; size: number }) => void,
  ): void;
  _removeFile(_req: unknown, file: { buffer?: Buffer }, cb: (err: Error | null) => void): void;
}

const chatFileStorage: MemoryStorageEngine = {
  _handleFile(_req, file, cb) {
    const chunks: Buffer[] = [];
    file.stream.on('data', (c: Buffer) => chunks.push(c));
    file.stream.on('error', cb);
    file.stream.on('end', () => {
      const buffer = Buffer.concat(chunks);
      cb(null, { buffer, size: buffer.length });
    });
  },
  _removeFile(_req, file, cb) {
    delete file.buffer;
    cb(null);
  },
};

/** Multer's memory-storage file shape (the fields this controller reads). */
interface UploadedFile {
  mimetype: string;
  size: number;
  buffer: Buffer;
}
@Controller('chat')
@UseGuards(ChatTokenGuard)
export class ChatFilesController {
  private readonly logger = new Logger(ChatFilesController.name);

  constructor(
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    private readonly audit: AuditService,
  ) {}

  @Post('files')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: chatFileStorage,
      limits: { fileSize: MAX_UPLOAD_BYTES + 1 },
    }),
  )
  async upload(
    @UploadedFile() file: UploadedFile | undefined,
    @Req() req: { user: ChatPrincipal },
  ) {
    if (!file) {
      throw domainError(
        ErrorCode.ValidationFailed,
        'Multipart field "file" is required',
        HttpStatus.BAD_REQUEST,
      );
    }
    // BEFORE any S3 call: dev/test run with STORAGE_DRIVER=none.
    if (!this.storage.available) {
      throw domainError(
        ErrorCode.StorageUnavailable,
        'Object storage is not configured',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    validateUpload(file.mimetype, file.size); // 415/413 domain errors (Task 3)
    const userId = req.user.userId;
    const key = storageKeyFor(userId, file.mimetype);
    let uploadUrl: string;
    try {
      uploadUrl = await this.storage.presignPut(key, file.mimetype);
    } catch (e) {
      // Unexpected S3 failure -> defined 503, never a raw 500 with a stack.
      // The key is chat/<userId>/<uuid>.<ext> — no PHI by design, so it is
      // safe to keep the error detail in logs.
      this.logger.error(`presignPut failed: ${e instanceof Error ? e.message : String(e)}`);
      throw domainError(
        ErrorCode.StorageUnavailable,
        'Upload URL could not be generated',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    await this.audit.append({
      actorId: userId,
      actorRole: req.user.type === 'staff' ? req.user.role : 'patient',
      action: 'chat.file_uploaded',
      entityType: 'chat_file',
      entityId: key,
      after: { contentType: file.mimetype, bytes: file.size },
    });
    return { data: { fileKey: key, uploadUrl, expiresIn: PRESIGN_TTL_SECONDS } };
  }
}
