import { PrismaClient, StaffRole } from '@prisma/client';

const prisma = new PrismaClient();

// Dev-only synthetic identities. NEVER real people or phones.
const devPassword = 'Dev-Only-Password-123!';

async function main() {
  const argon2 = await import('argon2');
  const hash = (p: string) => argon2.hash(p);
  const branchA = await prisma.branch.upsert({
    where: { id: 'branch-a' },
    update: {},
    create: {
      id: 'branch-a',
      name: 'Branch A — Nile',
      address: '12 Corniche El Nil, Cairo',
      taxRate: 0,
    },
  });
  const branchB = await prisma.branch.upsert({
    where: { id: 'branch-b' },
    update: {},
    create: {
      id: 'branch-b',
      name: 'Branch B — Maadi',
      address: '45 Road 9, Maadi, Cairo',
      taxRate: 0,
    },
  });

  const people = [
    {
      id: 'user-super-admin',
      fullName: 'Samia Owner',
      role: StaffRole.SUPER_ADMIN,
      phone: '+201001000001',
      branches: [] as string[],
    },
    {
      id: 'user-branch-admin-a',
      fullName: 'Ahmed Admin A',
      role: StaffRole.BRANCH_ADMIN,
      phone: '+201001000002',
      branches: [branchA.id],
    },
    {
      id: 'user-doctor-a',
      fullName: 'Dr. Layla Hassan',
      role: StaffRole.DOCTOR,
      phone: '+201001000003',
      branches: [branchA.id],
    },
    {
      id: 'user-reception-a',
      fullName: 'Rania Reception',
      role: StaffRole.RECEPTIONIST,
      phone: '+201001000004',
      branches: [branchA.id],
    },
    {
      id: 'user-branch-admin-b',
      fullName: 'Omar Admin B',
      role: StaffRole.BRANCH_ADMIN,
      phone: '+201001000005',
      branches: [branchB.id],
    },
    {
      id: 'user-doctor-b',
      fullName: 'Dr. Karim Adel',
      role: StaffRole.DOCTOR,
      phone: '+201001000006',
      branches: [branchB.id],
    },
  ];

  const passwordHash = await hash(devPassword);
  for (const p of people) {
    await prisma.user.upsert({
      where: { id: p.id },
      update: {},
      create: {
        id: p.id,
        fullName: p.fullName,
        role: p.role,
        phone: p.phone,
        passwordHash,
      },
    });
    for (const branchId of p.branches) {
      await prisma.staffAssignment.upsert({
        where: { userId_branchId: { userId: p.id, branchId } },
        update: {},
        create: { userId: p.id, branchId },
      });
    }
  }

  // Doctors: profile + per-branch fee + a Mon/Wed 09:00-14:00 schedule
  for (const d of [
    { doctorId: 'doctor-a', userId: 'user-doctor-a', branch: branchA.id, fee: 300 },
    { doctorId: 'doctor-b', userId: 'user-doctor-b', branch: branchB.id, fee: 400 },
  ]) {
    const doctor = await prisma.doctor.upsert({
      where: { id: d.doctorId },
      update: {},
      create: {
        id: d.doctorId,
        userId: d.userId,
        specialty: 'General Medicine',
        slotMinutes: 15,
      },
    });
    await prisma.doctorBranch.upsert({
      where: { doctorId_branchId: { doctorId: d.doctorId, branchId: d.branch } },
      update: {},
      create: { doctorId: d.doctorId, branchId: d.branch, consultationFee: d.fee },
    });
    for (const weekday of [1, 3]) {
      const existing = await prisma.doctorSchedule.findFirst({
        where: { doctorId: d.doctorId, branchId: d.branch, weekday },
      });
      if (!existing) {
        await prisma.doctorSchedule.create({
          data: {
            doctorId: d.doctorId,
            branchId: d.branch,
            weekday,
            start: '09:00',
            end: '14:00',
            breaks: JSON.stringify([{ start: '12:00', end: '12:30' }]),
          },
        });
      }
    }
    console.log(`seeded doctor ${doctor.id} at ${d.branch}`);
  }

  // Dev patient (OTP login: +201002000001 — code comes from the SMS provider's outbox in dev).
  const devPatientPhone = '+201002000001';
  const existingPatient = await prisma.patient.findUnique({ where: { mobile: devPatientPhone } });
  if (!existingPatient) {
    const patientUser = await prisma.user.create({
      data: { fullName: 'Dev Patient', phone: devPatientPhone, isPatientAccount: true },
    });
    await prisma.patient.create({
      data: {
        userId: patientUser.id,
        fullNameAr: 'مريض تجريبي',
        fullNameEn: 'Dev Patient',
        mobile: devPatientPhone,
        gender: 'male',
        dob: new Date('1990-01-15'),
        bloodType: 'A+',
      },
    });
    console.log(`seeded dev patient ${devPatientPhone}`);
  }

  // Lab test catalog (synthetic). Idempotent: upsert by nameEn, update {} — seeded only when absent.
  const labTests = [
    {
      id: 'lab-cbc',
      nameEn: 'CBC',
      nameAr: 'تعداد الدم الكامل',
      price: 150,
      resultType: 'NUMERIC' as const,
      unit: null,
    },
    {
      id: 'lab-fbs',
      nameEn: 'FBS',
      nameAr: 'سكر الصائم',
      price: 75,
      resultType: 'NUMERIC' as const,
      unit: 'mg/dL',
    },
    {
      id: 'lab-tsh',
      nameEn: 'TSH',
      nameAr: 'هرمون الغدة الدرقية',
      price: 250,
      resultType: 'NUMERIC' as const,
      unit: 'mIU/L',
    },
    {
      id: 'lab-urinalysis',
      nameEn: 'Urinalysis',
      nameAr: 'تحليل البول',
      price: 100,
      resultType: 'TEXT' as const,
      unit: null,
    },
  ];
  for (const t of labTests) {
    await prisma.labTest.upsert({
      where: { nameEn: t.nameEn },
      update: {},
      create: t,
    });
  }
  console.log(`seeded lab tests (${labTests.length})`);

  console.log('seed complete (dev-only synthetic data)');
}

// Minimal Phase 2.5 extension: export the seed so prisma/reset.ts can re-run it
// in-process after truncating. Direct-run behavior is unchanged.
export async function seed(): Promise<void> {
  try {
    await main();
  } finally {
    await prisma.$disconnect();
  }
}

// Run only when executed directly (tsx prisma/seed.ts), not when imported.
const scriptName = process.argv[1]?.split(/[\\/]/).pop();
if (scriptName === 'seed.ts') {
  seed().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
