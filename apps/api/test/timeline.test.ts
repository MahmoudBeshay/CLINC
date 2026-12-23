import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import argon2 from 'argon2';
import { INestApplication } from '@nestjs/common';
import { createTestApp, request as Request } from './helpers/test-app';
import { PrismaService } from '../src/prisma/prisma.service';
import { AppointmentStatus, StaffRole } from '@prisma/client';

/**
 * Patient 360 timeline (Phase 2, Task 9): GET /patients/{id}/timeline
 * - SA / BA / DOC only (REC 403 forbidden, per the brief's ruling).
 * - Patient-level 404 mirrors GET /patients/{id}: BA sees a patient only if it
 *   is reachable via their branch (creator branch or an appointment there);
 *   SA and DOC read ANY patient (cross-branch read per docs/02 notes).
 * - BA filters entries to their visible branches; SA/DOC see all branches.
 * - Entries: visit / lab / prescription, sorted by `at` DESC.
 * - Every successful staff GET writes audit patient.timeline_viewed
 *   (entityType patient, ids only — no clinical content).
 */
const PASSWORD = 'Timeline-Test-Pass-1!';
const BR_A = 'tl-branch-a';
const BR_B = 'tl-branch-b';
const PAT = 'tl-patient-1';
const PAT_EMPTY = 'tl-patient-empty';
const D_A = 'tl-doc-a';
const D_B = 'tl-doc-b';
const VIS_A = 'tl-visit-a';
const VIS_B = 'tl-visit-b';
const APPT_B = 'tl-appt-b';
const ORD = 'tl-lab-order-1';
const TEST_ID = 'tl-lab-test-1';

const U = {
  sa: 'tl-user-sa',
  baA: 'tl-user-ba-a',
  baB: 'tl-user-ba-b',
  docA: 'tl-user-doc-a',
  docB: 'tl-user-doc-b',
  recA: 'tl-user-rec-a',
};

// Distinct entry timestamps so the at-DESC ordering is observable:
// VIS_A (T0) < RX (T_ISSUED) < ORD (T1) < VIS_B (T2).
const base = Date.now();
const T0 = new Date(base - 48 * 3600_000); // visit A
const T_ISSUED = new Date(base - 47 * 3600_000); // prescription A issued
const T1 = new Date(base - 30 * 3600_000); // lab order A
const T2 = new Date(base - 24 * 3600_000); // visit B

describe('patient 360 timeline (Task 9)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  let phoneSeq = 400_000;

  const staff = async (id: string, role: StaffRole, branchId?: string) => {
    const phone = `+2019${phoneSeq++}`;
    await prisma.user.create({
      data: { id, fullName: id, phone, passwordHash: await argon2.hash(PASSWORD), role },
    });
    if (branchId) await prisma.staffAssignment.create({ data: { userId: id, branchId } });
    const res = await Request(app.getHttpServer())
      .post('/api/v1/auth/staff/login')
      .send({ phone, password: PASSWORD });
    tokens[id] = res.body.accessToken;
  };

  const getTimeline = (token: string, patientId: string) =>
    Request(app.getHttpServer())
      .get(`/api/v1/patients/${patientId}/timeline`)
      .set('Authorization', `Bearer ${token}`);

  const timelineAuditCount = (entityId: string) =>
    prisma.auditLog.count({ where: { action: 'patient.timeline_viewed', entityId } });

  beforeAll(async () => {
    ({ app, prisma } = await createTestApp());
    await app.listen(0);
    await prisma.branch.create({ data: { id: BR_A, name: 'TL A' } });
    await prisma.branch.create({ data: { id: BR_B, name: 'TL B' } });
    await staff(U.sa, StaffRole.SUPER_ADMIN);
    await staff(U.baA, StaffRole.BRANCH_ADMIN, BR_A);
    await staff(U.baB, StaffRole.BRANCH_ADMIN, BR_B);
    await staff(U.docA, StaffRole.DOCTOR, BR_A);
    await staff(U.docB, StaffRole.DOCTOR, BR_B);
    await staff(U.recA, StaffRole.RECEPTIONIST, BR_A);
    await prisma.doctor.create({ data: { id: D_A, userId: U.docA, slotMinutes: 15 } });
    await prisma.doctor.create({ data: { id: D_B, userId: U.docB, slotMinutes: 15 } });
    await prisma.patient.create({
      data: { id: PAT, fullNameAr: 'سجل موحّد', mobile: '+201500000401', createdByBranchId: BR_A },
    });
    // Patient with zero clinical data; creator branch A so BA-A can reach it.
    await prisma.patient.create({
      data: { id: PAT_EMPTY, fullNameAr: 'بدون سجل', mobile: '+201500000402', createdByBranchId: BR_A },
    });
    // Branch-B appointment: makes the patient reachable for BA-B and anchors visit B.
    await prisma.appointment.create({
      data: {
        id: APPT_B,
        branchId: BR_B,
        patientId: PAT,
        doctorId: D_B,
        slotStart: T2,
        slotMinutes: 15,
        status: AppointmentStatus.CHECKED_IN,
        source: 'RECEPTION',
      },
    });
    // Completed visit at branch A (walk-in): diagnoses + note + prescription.
    await prisma.visit.create({
      data: {
        id: VIS_A,
        branchId: BR_A,
        patientId: PAT,
        doctorId: D_A,
        status: 'COMPLETED',
        startedAt: T0,
        completedAt: new Date(T0.getTime() + 3600_000),
        vitals: { temperatureC: 37.1, heartRate: 72, spo2: 99 },
      },
    });
    await prisma.diagnosis.createMany({
      data: [
        { id: 'tl-dx-1', visitId: VIS_A, text: 'صداع', isPrimary: true },
        { id: 'tl-dx-2', visitId: VIS_A, text: 'حمى', icd10Code: 'R50.9' },
      ],
    });
    await prisma.clinicalNote.create({
      data: { id: 'tl-note-1', patientId: PAT, visitId: VIS_A, authorId: U.docA, type: 'NOTE', body: 'ملاحظة' },
    });
    await prisma.prescription.create({
      data: { id: 'tl-rx-1', visitId: VIS_A, doctorId: D_A, notes: 'شفا عاجل', issuedAt: T_ISSUED },
    });
    await prisma.prescriptionLine.createMany({
      data: [
        {
          id: 'tl-rxline-1',
          prescriptionId: 'tl-rx-1',
          medication: 'Paracetamol',
          dose: '500mg',
          route: 'oral',
          frequency: '2x/day',
          duration: '5 days',
        },
        {
          id: 'tl-rxline-2',
          prescriptionId: 'tl-rx-1',
          medication: 'Ibuprofen',
          dose: '200mg',
          route: 'oral',
          frequency: '3x/day',
          duration: '3 days',
        },
      ],
    });
    // Lab order + result at branch A (numeric).
    await prisma.labTest.create({
      data: { id: TEST_ID, nameAr: 'تحليل زمني', nameEn: 'tl-cbc', price: 150, resultType: 'NUMERIC', unit: 'g/dL' },
    });
    await prisma.labOrder.create({
      data: { id: ORD, visitId: VIS_A, branchId: BR_A, labTestId: TEST_ID, status: 'RESULT_READY', orderedBy: U.docA, createdAt: T1 },
    });
    await prisma.labResult.create({
      data: { labOrderId: ORD, valueNumeric: 14.5, enteredBy: U.docA, enteredAt: T1, source: 'INTERNAL' },
    });
    // Completed visit at branch B (cross-branch) — appointment-backed.
    await prisma.visit.create({
      data: {
        id: VIS_B,
        branchId: BR_B,
        patientId: PAT,
        doctorId: D_B,
        status: 'COMPLETED',
        startedAt: T2,
        completedAt: new Date(T2.getTime() + 3600_000),
        appointmentId: APPT_B,
      },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('SA sees every entry from both branches, sorted at DESC', async () => {
    const res = await getTimeline(tokens[U.sa], PAT);
    expect(res.status).toBe(200);
    const { patient, entries } = res.body.data;
    expect(patient).toMatchObject({ id: PAT, fullNameAr: 'سجل موحّد', active: true });
    expect(patient.mobile).toBe('+201500000401');
    // VIS_B (T2) > ORD (T1) > prescription (T_ISSUED) > VIS_A (T0)
    expect(entries.map((e: { kind: string }) => e.kind)).toEqual(['visit', 'lab', 'prescription', 'visit']);
    expect(entries[0].visitId).toBe(VIS_B);
    expect(entries[1].labOrderId).toBe(ORD);
    expect(entries[2].visitId).toBe(VIS_A);
    expect(entries[3].visitId).toBe(VIS_A);
    const atValues = entries.map((e: { at: string }) => new Date(e.at).getTime());
    expect(atValues).toEqual([...atValues].sort((a: number, b: number) => b - a));
    // Branch-B visit entry carries its appointment link.
    expect(entries[0].appointmentId).toBe(APPT_B);
    expect(entries[0].doctorName).toBe(U.docB);
  });

  it('DOC sees entries from ALL branches (cross-branch read)', async () => {
    const res = await getTimeline(tokens[U.docA], PAT);
    expect(res.status).toBe(200);
    const entries = res.body.data.entries;
    expect(entries).toHaveLength(4);
    expect(entries.some((e: { kind: string; visitId?: string }) => e.kind === 'visit' && e.visitId === VIS_B)).toBe(true);
    expect(entries.some((e: { kind: string; labOrderId?: string }) => e.kind === 'lab' && e.labOrderId === ORD)).toBe(true);
  });

  it('BA-A sees only branch-A entries (cross-branch visit hidden)', async () => {
    const res = await getTimeline(tokens[U.baA], PAT);
    expect(res.status).toBe(200);
    const entries = res.body.data.entries;
    expect(entries).toHaveLength(3);
    expect(entries.every((e: { branchId?: string }) => e.branchId === undefined || e.branchId === BR_A)).toBe(true);
    expect(entries.map((e: { kind: string }) => e.kind)).toEqual(['lab', 'prescription', 'visit']);
  });

  it('BA-B sees only branch-B entries (reachable via the branch-B appointment)', async () => {
    const res = await getTimeline(tokens[U.baB], PAT);
    expect(res.status).toBe(200);
    const entries = res.body.data.entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'visit', visitId: VIS_B, branchId: BR_B });
  });

  it('RECEPTIONIST is 403 forbidden', async () => {
    const res = await getTimeline(tokens[U.recA], PAT);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
  });

  it('each successful staff GET adds exactly one patient.timeline_viewed audit row (entityType patient, ids only)', async () => {
    const before = await timelineAuditCount(PAT);
    const res = await getTimeline(tokens[U.sa], PAT);
    expect(res.status).toBe(200);
    const after = await timelineAuditCount(PAT);
    expect(after).toBe(before + 1);
    const row = await prisma.auditLog.findFirst({
      where: { action: 'patient.timeline_viewed', entityId: PAT, actorId: U.sa },
      orderBy: { createdAt: 'desc' },
    });
    expect(row).toBeTruthy();
    expect(row!.entityType).toBe('patient');
    // Payload carries ids, never clinical content.
    const afterJson = JSON.stringify(row!.after ?? {});
    expect(afterJson).not.toContain('صداع');
    expect(afterJson).not.toContain('Paracetamol');
    expect(afterJson).not.toContain('ملاحظة');
  });

  it('a patient with no clinical data returns entries: [] and the patient block', async () => {
    const res = await getTimeline(tokens[U.baA], PAT_EMPTY);
    expect(res.status).toBe(200);
    expect(res.body.data.entries).toEqual([]);
    expect(res.body.data.patient).toMatchObject({ id: PAT_EMPTY, fullNameAr: 'بدون سجل', active: true });
  });

  it('missing patient -> 404 patient_not_found (and no audit row)', async () => {
    const before = await timelineAuditCount('tl-patient-missing');
    const res = await getTimeline(tokens[U.sa], 'tl-patient-missing');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('patient_not_found');
    expect(await timelineAuditCount('tl-patient-missing')).toBe(before);
  });

  it('visit / lab / prescription entries expose the documented fields', async () => {
    const res = await getTimeline(tokens[U.sa], PAT);
    expect(res.status).toBe(200);
    const entries = res.body.data.entries;
    const visitA = entries.find((e: { kind: string; visitId?: string }) => e.kind === 'visit' && e.visitId === VIS_A);
    expect(visitA).toMatchObject({
      kind: 'visit',
      visitId: VIS_A,
      branchId: BR_A,
      doctorName: U.docA,
      status: 'COMPLETED',
      appointmentId: null,
    });
    expect(visitA.at).toBe(T0.toISOString());
    expect(visitA.vitals).toMatchObject({ temperatureC: 37.1, heartRate: 72, spo2: 99 });
    expect(visitA.diagnoses).toHaveLength(2);
    expect(visitA.diagnoses[0]).toMatchObject({ text: 'صداع', isPrimary: true });
    expect(visitA.notes).toHaveLength(1);
    expect(visitA.notes[0]).toMatchObject({ type: 'NOTE', authorId: U.docA });

    const lab = entries.find((e: { kind: string }) => e.kind === 'lab');
    expect(lab).toMatchObject({
      kind: 'lab',
      labOrderId: ORD,
      testNameAr: 'تحليل زمني',
      testNameEn: 'tl-cbc',
      status: 'RESULT_READY',
    });
    expect(lab.at).toBe(T1.toISOString());
    expect(lab.result.valueNumeric).toBe('14.50'); // money/numeric rule: string, 2dp
    expect(typeof lab.result.valueNumeric).toBe('string');
    expect(lab.result.valueText).toBeNull();

    const rx = entries.find((e: { kind: string }) => e.kind === 'prescription');
    expect(rx).toMatchObject({ kind: 'prescription', visitId: VIS_A, doctorName: U.docA });
    expect(rx.at).toBe(T_ISSUED.toISOString());
    expect(rx.issuedAt).toBe(T_ISSUED.toISOString());
    expect(rx.lines).toHaveLength(2);
    expect(rx.lines[0]).toMatchObject({ medication: 'Paracetamol', dose: '500mg', route: 'oral', frequency: '2x/day', duration: '5 days' });
  });
});
