import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { LabResultType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { StaffPrincipal } from '../rbac/branch-scope.service';
import { CreateLabTestDto, LabTestDto, UpdateLabTestDto } from './labs.dto';

/**
 * Lab catalog (Phase 2, Task 6): clinic-wide reference data (lab_test has no
 * branchId — no branch scoping applies). Active-only reads with a substring
 * search on nameAr/nameEn; SA/BA create/patch; deactivation via active:false
 * (no delete). price is numeric(10,2) in the DB, string in the DTO.
 */
@Injectable()
export class LabsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** GET /lab-tests?search= — active tests only; case-insensitive contains. */
  async list(search?: string): Promise<LabTestDto[]> {
    const rows = await this.prisma.labTest.findMany({
      where: {
        active: true,
        ...(search
          ? {
              OR: [
                { nameAr: { contains: search, mode: 'insensitive' } },
                { nameEn: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { nameEn: 'asc' },
    });
    return rows.map(toLabTestDto);
  }

  /** POST /lab-tests: SA/BA (role enforced by the guard). nameEn is unique (409 on conflict). */
  async create(dto: CreateLabTestDto, principal: StaffPrincipal): Promise<LabTestDto> {
    let created;
    try {
      created = await this.prisma.labTest.create({
        data: {
          nameAr: dto.nameAr,
          nameEn: dto.nameEn,
          price: dto.price,
          resultType: dto.resultType,
          unit: dto.unit ?? null,
        },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException({
          error: { code: 'lab_test_name_taken', message: 'A lab test with this nameEn already exists' },
        });
      }
      throw err;
    }
    await this.audit.append({
      action: 'lab_test.created',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'lab_test',
      entityId: created.id,
      after: { nameAr: created.nameAr, nameEn: created.nameEn, price: created.price.toFixed(2) },
    });
    return toLabTestDto(created);
  }

  /**
   * PATCH /lab-tests/{id}: SA/BA. Partial update; `active: false` is the only
   * "delete" (deactivation). Unknown id is 404 lab_test_not_found.
   */
  async update(id: string, dto: UpdateLabTestDto, principal: StaffPrincipal): Promise<LabTestDto> {
    const existing = await this.prisma.labTest.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException({ error: { code: 'lab_test_not_found', message: 'Lab test not found' } });

    const data: Prisma.LabTestUpdateInput = {};
    if (dto.nameAr !== undefined) data.nameAr = dto.nameAr;
    if (dto.nameEn !== undefined) data.nameEn = dto.nameEn;
    if (dto.price !== undefined) data.price = dto.price;
    if (dto.resultType !== undefined) data.resultType = dto.resultType;
    if (dto.unit !== undefined) data.unit = dto.unit;
    if (dto.active !== undefined) data.active = dto.active;

    const updated = await this.prisma.labTest.update({ where: { id }, data });
    await this.audit.append({
      action: 'lab_test.updated',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'lab_test',
      entityId: id,
      before: toAuditSnapshot(existing),
      after: toAuditSnapshot(updated),
    });
    return toLabTestDto(updated);
  }
}

function toAuditSnapshot(t: { id: string; nameAr: string; nameEn: string; price: Prisma.Decimal; resultType: LabResultType; unit: string | null; active: boolean }) {
  return {
    nameAr: t.nameAr,
    nameEn: t.nameEn,
    // fixed 2dp — Decimal.toString() normalizes trailing zeros away ("12.5")
    price: t.price.toFixed(2),
    resultType: t.resultType,
    unit: t.unit,
    active: t.active,
  };
}

function toLabTestDto(t: {
  id: string;
  nameAr: string;
  nameEn: string;
  price: Prisma.Decimal;
  resultType: LabResultType;
  unit: string | null;
  active: boolean;
}): LabTestDto {
  return {
    id: t.id,
    nameAr: t.nameAr,
    nameEn: t.nameEn,
    // fixed 2dp — Decimal.toString() normalizes trailing zeros away ("12.5")
    price: t.price.toFixed(2),
    resultType: t.resultType,
    unit: t.unit,
    active: t.active,
  };
}
