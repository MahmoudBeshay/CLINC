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
import { InvoiceItemType, PaymentMethod } from '@prisma/client';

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

/**
 * Payment record body (Phase 3, Task 6). Sign/size checks (amount > 0,
 * 2-dp) live in the service: the pinned codes payment_amount_invalid /
 * validation_failed come back as 422/400, not the pipe's generic 400.
 */
export class RecordPaymentDto {
  @IsNumber({ allowNaN: false })
  amount!: number;

  @IsIn([PaymentMethod.CASH, PaymentMethod.CARD, PaymentMethod.FAWRY_CODE, PaymentMethod.OTHER])
  method!: PaymentMethod;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  reference?: string;
}

/**
 * Void body: `reason` is DTO-optional so the service can return the pinned
 * 422 void_requires_reason for a missing/empty reason instead of the
 * validation pipe's 400. Max length is enforced here (500).
 */
export class VoidInvoiceDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** Refund body: amount > 0 with 2dp enforced in the service (422 refund_amount_invalid). */
export class RefundDto {
  @IsNumber({ allowNaN: false })
  amount!: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  reference?: string;
}

/** Payment row as returned by recordPayment/refund — money as 2-dp strings. */
export interface PaymentRow {
  id: string;
  amount: string;
  method: string;
  reference: string | null;
  recordedBy: string;
  createdAt: Date;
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

/**
 * Patient-portal invoice row (Phase 3, Task 11): same money convention as
 * InvoiceListItem minus the patient-identity fields (the caller IS the patient).
 */
export interface PatientInvoiceListItem {
  id: string;
  status: string;
  currency: string;
  subtotal: string;
  discount: string;
  total: string;
  paid: string;
  balance: string;
  createdAt: Date;
  issuedAt: Date | null;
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
