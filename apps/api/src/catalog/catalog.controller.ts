import { Controller, Get, Query } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Public clinic catalog for the patient booking flow (docs/03-workflows.md W3:
 * "PAT picks branch -> doctor -> date"). Public information only — branch
 * names/addresses and doctor names/specialties. No PHI, no auth (ruling:
 * 06-api-design has no patient-facing branch/doctor list; the W3 flow
 * requires discovery; catalog data is non-sensitive by nature).
 */
@Controller()
export class CatalogController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('branches')
  async branches() {
    const data = await this.prisma.branch.findMany({
      where: { active: true },
      select: { id: true, name: true, address: true, phone: true },
      orderBy: { name: 'asc' },
    });
    return { data };
  }

  @Get('doctors')
  async doctors(@Query('branch') branch?: string) {
    const rows = await this.prisma.doctor.findMany({
      where: branch ? { branches: { some: { branchId: branch } } } : undefined,
      include: {
        user: { select: { fullName: true } },
        branches: { where: branch ? { branchId: branch } : undefined, select: { branchId: true, consultationFee: true } },
      },
      orderBy: { user: { fullName: 'asc' } },
    });
    const data = rows.map((d) => ({
      id: d.userId, // booking/availability are keyed by user id (06: /doctors/{id})
      fullName: d.user.fullName,
      specialty: d.specialty,
      branches: d.branches.map((b) => ({ branchId: b.branchId, consultationFee: b.consultationFee.toString() })),
    }));
    return { data };
  }
}
