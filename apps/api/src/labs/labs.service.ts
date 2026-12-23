import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { LabOrderStatus, LabResultSource, LabResultType, Prisma, StaffRole, VisitStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { NotificationService } from '../notifications/notification.service';
import { CreateLabOrderDto, CreateLabTestDto, EnterLabResultDto, LabOrderDto, LabTestDto, UpdateLabTestDto } from './labs.dto';

/**
 * Lab catalog (Phase 2, Task 6): clinic-wide reference data (lab_test has no
 * branchId — no branch scoping applies). Active-only reads with a substring
 * search on nameAr/nameEn; SA/BA create/patch; deactivation via active:false
 * (no delete). price is numeric(10,2) in the DB, string in the DTO.
 */
@Injectable()
export class LabsService {
  private readonly logger = new Logger(LabsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly scope: BranchScopeService,
    // NotificationsModule is @Global — no import needed in LabsModule.
    private readonly notifier: NotificationService,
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

  /**
   * POST /labs/orders (Phase 2, Task 7): DOCTOR (own visit) only per the
   * access matrix — SA/BA/REC all 403 forbidden. Check order:
   * visit exists (404 visit_not_found) -> lab test active
   * (404 lab_test_inactive) -> visit IN_PROGRESS (409 visit_completed) ->
   * role (403 forbidden) / ownership (403 visit_foreign). branchId comes from
   * the visit (branch-scoped entity); orderedBy = the ordering doctor's USER
   * id (the schema field has no FK — same convention as clinical_note.authorId
   * and the audit actorId). Audited lab.ordered with ids only (no PHI).
   */
  async order(dto: CreateLabOrderDto, principal: StaffPrincipal): Promise<LabOrderDto> {
    const visit = await this.prisma.visit.findUnique({ where: { id: dto.visitId } });
    if (!visit) throw this.notFound('visit_not_found', 'Visit not found');

    const labTest = await this.prisma.labTest.findUnique({ where: { id: dto.labTestId } });
    if (!labTest || !labTest.active) {
      throw this.notFound('lab_test_inactive', 'Lab test is inactive or not found');
    }

    if (visit.status === VisitStatus.COMPLETED) {
      throw new ConflictException({
        error: { code: 'visit_completed', message: 'Visit is completed and locked' },
      });
    }

    if (principal.role !== StaffRole.DOCTOR) {
      throw new ForbiddenException({
        error: { code: 'forbidden', message: 'Only doctors may order labs' },
      });
    }
    // visit.doctorId is the Doctor row id; the principal carries the user id.
    const self = await this.prisma.doctor.findUnique({ where: { userId: principal.userId } });
    if (!self || visit.doctorId !== self.id) {
      throw new ForbiddenException({
        error: { code: 'visit_foreign', message: 'You may only order labs for your own visits' },
      });
    }

    const patient = await this.prisma.patient.findUnique({
      where: { id: visit.patientId },
      select: { fullNameAr: true },
    });

    const created = await this.prisma.labOrder.create({
      data: {
        visitId: visit.id,
        branchId: visit.branchId,
        labTestId: labTest.id,
        orderedBy: principal.userId,
      },
    });
    await this.audit.append({
      action: 'lab.ordered',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'lab_order',
      entityId: created.id,
      branchId: visit.branchId,
      after: { visitId: visit.id, labTestId: labTest.id, orderedBy: principal.userId },
    });

    return {
      id: created.id,
      visitId: created.visitId,
      branchId: created.branchId,
      labTestId: created.labTestId,
      status: created.status,
      orderedBy: created.orderedBy,
      createdAt: created.createdAt,
      test: toLabTestDto(labTest),
      patientName: patient?.fullNameAr,
      result: null,
    };
  }

  private notFound(code: string, message: string) {
    return new NotFoundException({ error: { code, message } });
  }

  /**
   * Queue visibility (Task 8, per the brief's role list): SA and DOC see ALL
   * branches; BA/REC are scoped to their own branch via the shared helper.
   * (Deliberately wider than BranchScopeService.visibleBranchIds, which would
   * scope a DOC to their own branch — the brief assigns DOC all-branch queue
   * visibility; documented in the Task 8 report.)
   */
  private queueWhere(principal: StaffPrincipal): Record<string, unknown> {
    if (principal.role === StaffRole.SUPER_ADMIN || principal.role === StaffRole.DOCTOR) return {};
    return this.scope.branchWhere(principal);
  }

  /**
   * GET /labs/queue?status=ordered|result_ready (Phase 2, Task 8): the lab work
   * queue — LabOrderDto[] with test + patient name, oldest first (work queue is
   * FIFO). SA/DOC: all branches; BA/REC: own branch only.
   */
  async queue(status: 'ordered' | 'result_ready', principal: StaffPrincipal): Promise<LabOrderDto[]> {
    const rows = await this.prisma.labOrder.findMany({
      where: {
        status: status === 'ordered' ? LabOrderStatus.ORDERED : LabOrderStatus.RESULT_READY,
        ...this.queueWhere(principal),
      },
      orderBy: { createdAt: 'asc' },
      include: LAB_ORDER_INCLUDE,
    });
    return rows.map(toLabOrderDto);
  }

  /**
   * POST /labs/orders/{id}/result (Phase 2, Task 8): SA / BA(B) / REC(B) / DOC
   * (role enforced by the guard; branch scope in the lookup — branch-invisible
   * = 404, house pattern from visits). Check order: 404 lab_order_not_found ->
   * 409 lab_result_exists (order not ORDERED) -> 422 lab_result_type_mismatch
   * (the field matching test.resultType is required; the other is ignored).
   * One result per order (unique labOrderId); order -> RESULT_READY in the same
   * transaction as the result create. Then: audit lab.result_entered (patient
   * id only — clinical values are PHI and stay out of the audit row), and
   * notify the patient's portal user (patient.userId, house pattern from the
   * appointment flow) with 'lab_result' — silently skipped when the patient has
   * no portal account, exactly like booking_confirm.
   */
  async enterResult(id: string, dto: EnterLabResultDto, principal: StaffPrincipal): Promise<LabOrderDto> {
    const order = await this.prisma.labOrder.findFirst({
      where: { id, ...this.queueWhere(principal) },
      include: LAB_ORDER_INCLUDE,
    });
    if (!order) throw this.notFound('lab_order_not_found', 'Lab order not found');

    if (order.status !== LabOrderStatus.ORDERED) {
      throw new ConflictException({
        error: { code: 'lab_result_exists', message: 'A result already exists for this lab order' },
      });
    }

    const numeric = order.labTest.resultType === LabResultType.NUMERIC;
    if (numeric && dto.valueNumeric === undefined) {
      throw new UnprocessableEntityException({
        error: { code: 'lab_result_type_mismatch', message: 'This test expects a numeric value (valueNumeric)' },
      });
    }
    if (!numeric && !dto.valueText) {
      throw new UnprocessableEntityException({
        error: { code: 'lab_result_type_mismatch', message: 'This test expects a text value (valueText)' },
      });
    }

    const [result] = await this.prisma.$transaction(async (tx) => {
      const created = await tx.labResult.create({
        data: {
          labOrderId: order.id,
          valueNumeric: numeric ? dto.valueNumeric : null,
          valueText: numeric ? null : dto.valueText,
          enteredBy: principal.userId,
          enteredAt: new Date(),
          source: LabResultSource.INTERNAL,
        },
      });
      await tx.labOrder.update({
        where: { id: order.id },
        data: { status: LabOrderStatus.RESULT_READY },
      });
      return [created];
    });

    await this.audit.append({
      action: 'lab.result_entered',
      actorId: principal.userId,
      actorRole: principal.role,
      entityType: 'lab_order',
      entityId: order.id,
      branchId: order.branchId,
      // ids only — the clinical value itself is PHI and stays out of the audit row
      after: { labOrderId: order.id, patientId: order.visit.patientId, labTestId: order.labTestId },
    });

    // Best-effort patient notification (F10): skipped when the patient has no
    // portal identity yet (no user to notify) — same convention as appointments.
    // A notification failure must never lose a recorded result: catch + log
    // (labOrderId only — no PHI) and continue with the 201.
    const portalUserId = order.visit.patient.userId;
    if (portalUserId) {
      try {
        await this.notifier.notify(portalUserId, 'lab_result', {
          labOrderId: order.id,
          testNameEn: order.labTest.nameEn,
          unit: order.labTest.unit,
        });
      } catch (err) {
        this.logger.error(
          `lab_result notification failed labOrderId=${order.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return toLabOrderDto({ ...order, status: LabOrderStatus.RESULT_READY, result });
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

/** Shared include for the queue + result entry (test + patient name/portal link + result). */
const LAB_ORDER_INCLUDE = {
  labTest: true,
  result: true,
  visit: { select: { patientId: true, patient: { select: { fullNameAr: true, userId: true } } } },
} as const;

/** LabOrderDto mapper — valueNumeric is a STRING (numeric money rule). */
function toLabOrderDto(o: {
  id: string;
  visitId: string;
  branchId: string;
  labTestId: string;
  status: LabOrderStatus;
  orderedBy: string;
  createdAt: Date;
  labTest: { id: string; nameAr: string; nameEn: string; price: Prisma.Decimal; resultType: LabResultType; unit: string | null; active: boolean };
  result: { valueNumeric: Prisma.Decimal | null; valueText: string | null; enteredBy: string; enteredAt: Date; source: LabResultSource } | null;
  visit: { patientId: string; patient: { fullNameAr: string; userId: string | null } };
}): LabOrderDto {
  return {
    id: o.id,
    visitId: o.visitId,
    branchId: o.branchId,
    labTestId: o.labTestId,
    status: o.status,
    orderedBy: o.orderedBy,
    createdAt: o.createdAt,
    test: toLabTestDto(o.labTest),
    patientName: o.visit.patient.fullNameAr,
    result: o.result
      ? {
          valueNumeric: o.result.valueNumeric === null ? null : o.result.valueNumeric.toFixed(2),
          valueText: o.result.valueText,
          enteredBy: o.result.enteredBy,
          enteredAt: o.result.enteredAt,
          source: o.result.source,
        }
      : null,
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
