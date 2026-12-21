import { Injectable } from '@nestjs/common';
import { cairoDate, toCairoDayKey, addDays } from './cairo-tz';

export interface DaySchedule {
  start: string; // "HH:MM" Cairo
  end: string; // "HH:MM" Cairo
  breaks: { start: string; end: string }[]; // "HH:MM" Cairo
}

/**
 * Pure slot engine (docs/01-prd.md F2: "Slots generated from schedule";
 * F3: 30-day window, self-cancel free >= 24h). No DB access — availability
 * (Task 6) combines this with booked-slot queries.
 */
@Injectable()
export class SlotsService {
  /**
   * Tile one calendar day (midnight-cairo Date) at slotMinutes steps.
   * A slot is emitted iff it starts at/after `start`, ends by `end`, and does
   * not OVERLAP any break (a break touching only the slot boundary is fine).
   * Returns UTC Dates.
   */
  slotsForDay(schedule: DaySchedule, slotMinutes: number, day: Date): Date[] {
    const [y, m, d] = toCairoDayKey(day).split('-').map(Number);
    const toUtcMs = (hm: string): number => {
      const [hh, mm] = hm.split(':').map(Number);
      return Date.UTC(y, m - 1, d, hh, mm) - 3 * 60 * 60 * 1000;
    };
    const startMs = toUtcMs(schedule.start);
    const endMs = toUtcMs(schedule.end);
    const stepMs = slotMinutes * 60 * 1000;
    const breaks = schedule.breaks.map((b) => ({ s: toUtcMs(b.start), e: toUtcMs(b.end) }));

    const slots: Date[] = [];
    for (let t = startMs; t + stepMs <= endMs; t += stepMs) {
      const overlapsBreak = breaks.some((b) => b.s < t + stepMs && b.e > t);
      if (!overlapsBreak) slots.push(new Date(t));
    }
    return slots;
  }

  /** PRD F3: 30-day window, inclusive, in Cairo calendar days. */
  isWithinWindow(day: Date, now: Date): boolean {
    const today = cairoDateFromInstant(now);
    const key = toCairoDayKey(day);
    return key >= toCairoDayKey(today) && key <= toCairoDayKey(addDays(today, 30));
  }

  /** PRD F3: patient self-cancel free >= 24h before slot start; boundary included. */
  isCancellableByPatient(slotStart: Date, now: Date): boolean {
    return slotStart.getTime() - now.getTime() >= 24 * 60 * 60 * 1000;
  }
}

function cairoDateFromInstant(instant: Date): Date {
  const key = toCairoDayKey(instant);
  const [y, m, d] = key.split('-').map(Number);
  return cairoDate(y, m, d);
}
