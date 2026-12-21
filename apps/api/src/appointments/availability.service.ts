import { Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { AppointmentStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BranchScopeService, StaffPrincipal } from '../rbac/branch-scope.service';
import { SlotsService, DaySchedule } from '../slots/slots.service';
import { cairoDate } from '../slots/cairo-tz';

export interface SlotInfo {
  start: string; // ISO UTC
  available: boolean;
  slotMinutes: number;
}

type Principal = StaffPrincipal | { type: 'patient'; userId: string };

/**
 * Live availability (docs/01-prd.md F2/F3, NFR p95 < 300ms): slots come from
 * the doctor's weekly schedule for the requested day; a slot is unavailable
 * when a SCHEDULED/CHECKED_IN appointment holds it or when it is in the past.
 */
@Injectable()
export class AvailabilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly slots: SlotsService,
    private readonly scope: BranchScopeService,
  ) {}

  async availability(
    doctorUserId: string,
    dateStr: string,
    branchId: string | undefined,
    principal: Principal,
  ): Promise<{ date: string; slots: SlotInfo[] }> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
      throw new UnprocessableEntityException({
        error: { code: 'date_out_of_window', message: 'date must be YYYY-MM-DD' },
      });
    }
    const [y, m, d] = dateStr.split('-').map(Number);
    const day = cairoDate(y, m, d);
    if (!this.slots.isWithinWindow(day, new Date())) {
      throw new UnprocessableEntityException({
        error: { code: 'date_out_of_window', message: 'Date is outside the 30-day booking window' },
      });
    }

    const doctor = await this.prisma.doctor.findUnique({
      where: { userId: doctorUserId },
      include: { schedules: true },
    });
    if (!doctor) throw this.notFound();

    const isStaff = 'role' in (principal as object);
    const visible: string[] | 'all' = isStaff ? this.scope.visibleBranchIds(principal as StaffPrincipal) : 'all';
    if (branchId) {
      // 404 (not 403) when the branch is outside the caller's scope: don't leak
      // which branches exist / are scheduled (plan: "not in a visible branch → 404").
      if (visible !== 'all' && !visible.includes(branchId)) throw this.notFound();
      const scheduledInBranch = doctor.schedules.some((s) => s.branchId === branchId);
      if (!scheduledInBranch) throw this.notFound();
    }

    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // cairo calendar date
    const schedules = doctor.schedules.filter(
      (s) =>
        s.weekday === weekday &&
        (!branchId || s.branchId === branchId) &&
        (visible === 'all' || visible.includes(s.branchId)),
    );

    const now = new Date();
    const booked = await this.prisma.appointment.findMany({
      where: {
        doctorId: doctor.id,
        slotStart: { gte: day, lt: new Date(day.getTime() + 86_400_000) },
        status: { in: [AppointmentStatus.SCHEDULED, AppointmentStatus.CHECKED_IN] },
      },
      select: { slotStart: true },
    });
    const bookedSet = new Set(booked.map((a) => a.slotStart.toISOString()));

    const slots: SlotInfo[] = [];
    for (const s of schedules) {
      const schedule: DaySchedule = { start: s.start, end: s.end, breaks: JSON.parse(s.breaks || '[]') };
      for (const t of this.slots.slotsForDay(schedule, doctor.slotMinutes, day)) {
        const iso = t.toISOString();
        slots.push({
          start: iso,
          available: t.getTime() > now.getTime() && !bookedSet.has(iso),
          slotMinutes: doctor.slotMinutes,
        });
      }
    }
    slots.sort((a, b) => a.start.localeCompare(b.start));
    return { date: dateStr, slots };
  }

  private notFound() {
    return new NotFoundException({
      error: { code: 'not_found', message: 'Doctor not available on this branch' },
    });
  }
}
