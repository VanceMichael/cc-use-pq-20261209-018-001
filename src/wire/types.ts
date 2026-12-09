export const limits = Object.freeze({
  packetBytes: 1024 * 1024,
  frameBytes: 32 * 1024,
  services: 256,
  marks: 128,
  maximumOffset: 4320,
  dateMax: 36524,
});
export type FaultKind = 'truncated' | 'invalid' | 'limit' | 'checksum' | 'trailing'
  | 'version' | 'conflict' | 'missing' | 'mismatch' | 'incomplete';

export class ExhibitFault extends Error {
  constructor(
    readonly kind: FaultKind,
    message: string,
    readonly at?: number,
  ) {
    super(message);
    this.name = 'ExhibitFault';
  }
}

export function fail(kind: FaultKind, message: string, offset?: number): never {
  throw new ExhibitFault(kind, message, offset);
}

export function boundedInt(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('invalid', `${label} 超出整数范围 ${min} 至 ${max}`);
  }
  return value;
}

export function token(value: unknown, label: string, max = 24): string {
  if (typeof value !== 'string' || !/^[A-Z0-9][A-Z0-9-]*$/.test(value)
      || value.length > max) {
    fail('invalid', `${label} 应为 1 至 ${max} 位大写字母、数字或连字符`);
  }
  return value;
}

export function readable(value: unknown, label: string, max = 96): string {
  if (typeof value !== 'string' || !value.trim() || value.trim() !== value
      || /[\p{Cc}\p{Cs}\p{Cf}]/u.test(value) || Buffer.byteLength(value, 'utf8') > max) {
    fail('invalid', `${label} 应为有效的 UTF-8 文本，且不得超过 ${max} 字节`);
  }
  return value;
}

export function day(value: unknown): number {
  return boundedInt(value, 0, limits.dateMax, '演示日');
}

export interface Mark {
  readonly station: string;
  readonly name: string;
  readonly arrival: number | null;
  readonly departure: number | null;
  readonly boards: boolean;
  readonly alights: boolean;
}

export interface Service {
  readonly id: string;
  readonly label: string;
  readonly firstDay: number;
  readonly lastDay: number;
  readonly daysOfWeek: number;
  readonly marks: readonly Mark[];
}

export interface Edition {
  readonly number: number;
  readonly issuer: string;
  readonly starts: number;
  readonly ends: number;
  readonly services: readonly Service[];
}
