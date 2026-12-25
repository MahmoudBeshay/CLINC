import {
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Chat message send body (Task 8): at least one of body/files (checked in the
 * service -> 422 chat_message_empty; both optional at the DTO level).
 */
export class SendChatMessageDto {
  /** 1..4000 chars when present (400 validation_failed beyond). */
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body?: string;

  /**
   * Attachments previously presigned by the upload endpoint (Task 9): the key
   * must match the chat-file shape (isChatFileKey) or it is rejected here.
   */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ChatFileDto)
  files?: ChatFileDto[];
}

export class ChatFileDto {
  @IsString()
  fileKey!: string;

  @IsString()
  contentType!: string;

  @IsNumber({ allowNaN: false })
  @Min(1)
  bytes!: number;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name?: string;
}
