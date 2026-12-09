import { readDate } from '../src/catalog/calendar.js';
import type { Edition, Mark, Service } from '../src/wire/types.js';

export const oldLast = readDate('2026-12-27');
export const cutover = readDate('2026-12-28');
export const oldFirst = oldLast - 5;
export const newLast = cutover + 5;
export const issuer = 'EXHIBIT';

export function station(station: string, name: string, arrival: number | null, departure: number | null): Mark {
  return { station, name, arrival, departure, boards: departure !== null, alights: arrival !== null };
}

export function night(id: string, label: string, firstDay: number, lastDay: number): Service {
  return {
    id, label, firstDay, lastDay, daysOfWeek: 127,
    marks: [
      station('HILL', '山架展台', null, 1420),
      station('RIVER', '河边展台', 1450, 1455),
      station('YARD', '松场展台', 1500, null),
    ],
  };
}

export function matinee(id: string, label: string, firstDay: number, lastDay: number): Service {
  return {
    id, label, firstDay, lastDay, daysOfWeek: 127,
    marks: [station('HILL', '山架展台', null, 540), station('YARD', '松场展台', 630, null)],
  };
}

export function earlier(): Edition {
  return {
    issuer, number: 17, starts: oldFirst, ends: oldLast,
    services: [
      night('LIGHT', 'Q011', oldFirst, oldLast),
      matinee('PAPER', 'Q017', oldFirst, oldLast),
      matinee('BRASS', 'Q023', oldFirst, oldLast),
    ],
  };
}

export function later(): Edition {
  return {
    issuer, number: 18, starts: cutover, ends: newLast,
    services: [
      night('LIGHT', 'A011', cutover, newLast),
      matinee('PAPER', 'Q017', cutover, newLast),
      matinee('GLASS', 'Q023', cutover, newLast),
    ],
  };
}
