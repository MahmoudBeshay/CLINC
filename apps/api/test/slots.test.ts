import { describe, it, expect } from 'vitest';
import { cairoDate, toCairoDayKey, addDays } from '../src/slots/cairo-tz';
import { SlotsService } from '../src/slots/slots.service';

/**
 * Slot engine (docs/01-prd.md F2/F3, docs/03-workflows.md W3):
 * slots tile the schedule at the doctor's slot_minutes; breaks exclude every
 * slot that overlaps them; 30-day booking window; self-cancel free >= 24h.
 */
const service = new SlotsService();
const DAY = cairoDate(2026, 12, 28); // a calendar day in clinic time (Africa/Cairo)
const NOW = new Date('2026-12-21T12:00:00.000Z'); // Cairo 15:00

const h = (hh: number, mm = 0) => new Date(Date.UTC(2026, 11, 28, hh, mm)); // slot times given in UTC

describe('cairo-tz (fixed UTC+3, no DST)', () => {
  it('cairoDate places midnight Cairo at 21:00 UTC the previous day', () => {
    expect(DAY.toISOString()).toBe('2026-12-27T21:00:00.000Z');
  });
  it('toCairoDayKey renders the Cairo calendar date', () => {
    expect(toCairoDayKey(DAY)).toBe('2026-12-28');
    expect(toCairoDayKey(new Date('2026-12-28T02:00:00.000Z'))).toBe('2026-12-28'); // Cairo 05:00
    expect(toCairoDayKey(new Date('2026-12-28T20:59:59.000Z'))).toBe('2026-12-28'); // Cairo 23:59
    expect(toCairoDayKey(new Date('2026-12-28T21:00:00.000Z'))).toBe('2026-12-29'); // Cairo 00:00 next day
  });
  it('addDays steps Cairo calendar days', () => {
    expect(toCairoDayKey(addDays(DAY, 1))).toBe('2026-12-29');
  });
});

describe('slotsForDay — tiling and breaks', () => {
  it('09:00-10:00 at 15 min -> exactly 4 slots at 09:00/09:15/09:30/09:45 Cairo', () => {
    const slots = service.slotsForDay(
      { start: '09:00', end: '10:00', breaks: [] },
      15,
      DAY,
    );
    expect(slots).toEqual([h(6), h(6, 15), h(6, 30), h(6, 45)]); // 09:00 Cairo = 06:00 UTC
  });

  it('09:00-10:00 at 30 min -> 2 slots', () => {
    const slots = service.slotsForDay({ start: '09:00', end: '10:00', breaks: [] }, 30, DAY);
    expect(slots).toEqual([h(6), h(6, 30)]);
  });

  it('a slot that would end after the schedule end is not emitted', () => {
    const slots = service.slotsForDay({ start: '09:00', end: '09:20', breaks: [] }, 15, DAY);
    expect(slots).toEqual([h(6)]); // 09:15+15m = 09:30 > 09:20
  });

  it('aligned break 09:15-09:45 drops both overlapping slots, keeps 09:00 and 09:45', () => {
    const slots = service.slotsForDay(
      { start: '09:00', end: '10:00', breaks: [{ start: '09:15', end: '09:45' }] },
      15,
      DAY,
    );
    expect(slots).toEqual([h(6), h(6, 45)]);
  });

  it('UNALIGNED break 09:07-09:23 drops 09:00 and 09:15 slots (overlap rule), keeps 09:30', () => {
    const slots = service.slotsForDay(
      { start: '09:00', end: '10:00', breaks: [{ start: '09:07', end: '09:23' }] },
      15,
      DAY,
    );
    expect(slots).toEqual([h(6, 30), h(6, 45)]);
  });
});

describe('30-day booking window (PRD F3, inclusive)', () => {
  const TODAY = cairoDate(2026, 12, 21); // NOW is Cairo 15:00 on 2026-12-21

  it('a day 7 days ahead is inside the window', () => {
    expect(service.isWithinWindow(DAY, NOW)).toBe(true); // 2026-12-28
  });

  it('today and today+30 are inside; today+31 is outside', () => {
    expect(service.isWithinWindow(TODAY, NOW)).toBe(true);
    expect(service.isWithinWindow(addDays(TODAY, 30), NOW)).toBe(true);
    expect(service.isWithinWindow(addDays(TODAY, 31), NOW)).toBe(false);
  });

  it('past days are outside', () => {
    expect(service.isWithinWindow(addDays(TODAY, -1), NOW)).toBe(false);
  });
});

describe('24h self-cancel rule (PRD F3: free >= 24h before)', () => {
  it('exactly 24h is cancellable (boundary)', () => {
    const slotStart = new Date(NOW.getTime() + 24 * 3600 * 1000);
    expect(service.isCancellableByPatient(slotStart, NOW)).toBe(true);
  });
  it('24h minus a second is NOT cancellable', () => {
    const slotStart = new Date(NOW.getTime() + 24 * 3600 * 1000 - 1000);
    expect(service.isCancellableByPatient(slotStart, NOW)).toBe(false);
  });
  it('past slots are not cancellable', () => {
    expect(service.isCancellableByPatient(new Date(NOW.getTime() - 1000), NOW)).toBe(false);
  });
});
