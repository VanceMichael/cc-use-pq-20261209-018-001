import { boundedInt, day, fail, limits } from '../wire/types.js';

export const minutesPerDay = 1440;
const weekLength = 7;
const epoch = Date.UTC(2026, 0, 1);
const thursdayFromMonday = 3;
const millisecondsPerDay = 86_400_000;

export interface Clock {
  readonly day: number;
  readonly minute: number;
}
export interface DayRange {
  readonly starts: number;
  readonly ends: number;
}

export function clock(input: Clock): Clock {
  return { day: day(input.day), minute: boundedInt(input.minute, 0, minutesPerDay - 1, '本地分钟') };
}

export function absolute(input: Clock): number {
  const checked = clock(input);
  return checked.day * minutesPerDay + checked.minute;
}

export function onServiceDay(origin: number, offset: number): Clock {
  day(origin);
  boundedInt(offset, 0, limits.maximumOffset, '时刻偏移量');
  const value = origin * minutesPerDay + offset;
  return clock({ day: Math.floor(value / minutesPerDay), minute: value % minutesPerDay });
}

export function range(starts: number, ends: number): DayRange {
  if (day(starts) > day(ends)) {
    fail('invalid', '日期范围倒置');
  }
  return { starts, ends };
}

export function overlap(left: DayRange, right: DayRange): DayRange | null {
  const starts = Math.max(left.starts, right.starts);
  const ends = Math.min(left.ends, right.ends);
  return starts <= ends ? { starts, ends } : null;
}

export function contains(period: DayRange, target: number): boolean {
  return period.starts <= target && target <= period.ends;
}

export function weekday(value: number): number {
  return (day(value) + thursdayFromMonday) % weekLength;
}

export function operates(mask: number, origin: number): boolean {
  boundedInt(mask, 1, 127, '开行星期');
  return (mask & (1 << weekday(origin))) !== 0;
}

export function firstOperatingDay(period: DayRange, mask: number): number | null {
  const { starts, ends } = range(period.starts, period.ends);
  for (let candidate = starts; candidate <= ends && candidate < starts + weekLength; candidate += 1) {
    if (operates(mask, candidate)) {
      return candidate;
    }
  }
  return null;
}

export function readDate(input: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    fail('invalid', '日期应为年-月-日');
  }
  const millis = Date.parse(input + 'T00:00:00.000Z');
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== input) {
    fail('invalid', '日期不存在');
  }
  return day((millis - epoch) / millisecondsPerDay);
}

export function printDate(value: number): string {
  return new Date(epoch + day(value) * millisecondsPerDay).toISOString().slice(0, 10);
}

export function printTime(input: Clock): string {
  const { day: value, minute } = clock(input);
  const hour = String(Math.floor(minute / 60)).padStart(2, '0');
  const part = String(minute % 60).padStart(2, '0');
  return `${printDate(value)} ${hour}:${part}`;
}
