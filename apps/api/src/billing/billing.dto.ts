import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { InvoiceItemType } from '@prisma/client';

/**
 * Invoice money DTOs (Phase 3, Task 5). Standard class-validator checks here;
 * the 2-decimal money guarantee is enforced in the service through Task 4's
 * toCents (stable `amount_not_2dp` rejection -> 400 validation_failed).
 */
export class ItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  description!: string;

  @IsInt()
  @Min(1)
  @Max(1000)
  qty!: number;

  @IsNumber({ allowNaN: false })
  @Min(0)
  unitPrice!: number;

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(0)
  discount?: number;

  @IsIn([InvoiceItemType.CONSULTATION, InvoiceItemType.LAB, InvoiceItemType.OTHER])
  itemType!: InvoiceItemType;
}

/** Manual invoice body: patient + line items; optional visit link and invoice-level discount. */
export class CreateInvoiceDto {
  // Plain string id (same convention as visits/appointments DTOs).
  @IsString()
  @IsNotEmpty()
  patientId!: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  visitId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ItemDto)
  items!: ItemDto[];

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(0)
  discount?: number;
}

/**
 * Invoice update body (OPEN only): full item replacement and/or a new
 * invoice-level discount. At least one field is required — the service
 * rejects an empty patch with 400 validation_failed.
 */
export class UpdateInvoiceDto {
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ItemDto)
  items?: ItemDto[];

  @IsOptional()
  @IsNumber({ allowNaN: false })
  @Min(0)
  discount?: number;
}

/** Invoice list row — all money as 2-dp strings (docs/06 money convention). */
export interface InvoiceListItem {
  id: string;
  status: string;
  currency: string;
  subtotal: string;
  discount: string;
  total: string;
  /** Σ payments including negative refunds. */
  paid: string;
  /** total − paid, floored at 0. */
  balance: string;
  createdAt: Date;
  issuedAt: Date | null;
  patient: { fullNameAr: string; mobile: string };
}

/** Full invoice read (staff detail + patient self-scope). */
export interface InvoiceDetail extends InvoiceListItem {
  branchId: string;
  visitId: string | null;
  taxRate: string;
  voidReason: string | null;
  voidBy: string | null;
  items: {
    id: string;
    description: string;
    qty: number;
    unitPrice: string;
    discount: string;
    itemType: string;
  }[];
  payments: {
    id: string;
    amount: string;
    method: string;
    reference: string | null;
    recordedBy: string;
    createdAt: Date;
  }[];
}
