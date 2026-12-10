import type { Transition } from '../catalog/transition.js';
import { readDate } from '../catalog/calendar.js';
import type { Window } from '../journey/display.js';
import { boundedInt, day, fail, limits, readable, token, type Edition, type Mark, type Service } from '../wire/types.js';
import type { ReceiptRequest } from './receipt.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const jsonLimit = 2 * limits.packetBytes;

export function parseJson(bytes: Buffer): unknown {
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    fail('invalid', '输入文件不是 UTF-8 JSON');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail('invalid', '输入文件中的 JSON 无法解析');
  }
}

function object(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid', '需要提供 JSON 对象');
  }
  const result = value as Record<string, unknown>;
  for (const k of required) {
    if (!Object.hasOwn(result, k)) {
      fail('invalid', `缺少字段 ${k}`);
    }
  }
  const allowed = new Set([...required, ...optional]);
  for (const name of Object.keys(result)) {
    if (!allowed.has(name)) {
      fail('invalid', `输入包含未定义字段 ${name.slice(0, 64)}`);
    }
  }
  return result;
}

function rows(value: unknown, label: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value)) {
    fail('invalid', `${label} 需要是数组`);
  }
  boundedInt(value.length, min, max, label);
  return value;
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    fail('invalid', `${label} 需要是布尔值`);
  }
  return value;
}

function nullableMinute(value: unknown): number | null {
  return value === null ? null : boundedInt(value, 0, limits.maximumOffset, '车站分钟');
}

function date(value: unknown): number {
  return typeof value === 'string' ? readDate(value) : day(value);
}

function mark(value: unknown): Mark {
  const item = object(value, ['station', 'name', 'arrival', 'departure', 'boards', 'alights']);
  return {
    station: token(item.station, '站点简称'),
    name: readable(item.name, '站点展台名称'),
    arrival: nullableMinute(item.arrival),
    departure: nullableMinute(item.departure),
    boards: boolean(item.boards, '可上车'),
    alights: boolean(item.alights, '可下车'),
  };
}

function service(value: unknown): Service {
  const item = object(value, ['id', 'label', 'firstDay', 'lastDay', 'daysOfWeek', 'marks']);
  return {
    id: token(item.id, '固定行程编号'),
    label: token(item.label, '展签车号', 18),
    firstDay: date(item.firstDay),
    lastDay: date(item.lastDay),
    daysOfWeek: boundedInt(item.daysOfWeek, 1, 127, '营业日掩码'),
    marks: rows(item.marks, '停站记录', 2, limits.marks).map(mark),
  };
}

export function readEdition(value: unknown): Edition {
  const item = object(value, ['number', 'issuer', 'starts', 'ends', 'services']);
  return {
    number: boundedInt(item.number, 1, 0xffffffff, '版次'),
    issuer: token(item.issuer, '发布单位'),
    starts: date(item.starts),
    ends: date(item.ends),
    services: rows(item.services, '行程列表', 1, limits.services).map(service),
  };
}

/** 更正 JSON 只列出发送方要替换的完整行程；原册身份由命令行所指明的原件绑定。 */
export function readCorrection(value: unknown): Service[] {
  const item = object(value, ['services']);
  return rows(item.services, '更正行程', 1, limits.services).map(service);
}

function clock(value: unknown): { day: number; minute: number } {
  const item = object(value, ['day', 'minute']);
  return { day: date(item.day), minute: boundedInt(item.minute, 0, 1439, '本地分钟') };
}

export function readWindow(value: unknown): Window {
  const item = object(value, ['issuer', 'from', 'to', 'earliest', 'latest'], ['label', 'limit']);
  return {
    issuer: token(item.issuer, '发布单位'),
    from: token(item.from, '上车站'),
    to: token(item.to, '下车站'),
    earliest: clock(item.earliest),
    latest: clock(item.latest),
    ...(item.label === undefined ? {} : { label: token(item.label, '展签车号', 18) }),
    ...(item.limit === undefined ? {} : { limit: boundedInt(item.limit, 1, 200, '返回数量') }),
  };
}

export function readReceiptRequest(value: unknown): ReceiptRequest {
  const item = object(value, ['edition', 'destination', 'selections']);
  const raw = object(item.edition, ['issuer', 'number']);
  const selections = rows(item.selections, '展签', 1, 32).map(selection => {
    const row = object(selection, ['service', 'origin', 'boardAt', 'leaveAt']);
    return {
      service: token(row.service, '固定行程编号'),
      origin: date(row.origin),
      boardAt: boundedInt(row.boardAt, 0, limits.marks - 1, '上车站序号'),
      leaveAt: boundedInt(row.leaveAt, 0, limits.marks - 1, '下车站序号'),
    };
  });
  return {
    edition: { issuer: token(raw.issuer, '发布单位'), number: boundedInt(raw.number, 1, 0xffffffff, '版次') },
    destination: readable(item.destination, '领用展台'),
    selections,
  };
}

export function readTransition(value: unknown): Transition {
  const item = object(value, ['issuer', 'previous', 'next', 'beforeDay', 'afterDay']);
  const issuer = token(item.issuer, '发布单位');
  return {
    previous: { issuer, number: boundedInt(item.previous, 1, 0xffffffff, '旧版') },
    next: { issuer, number: boundedInt(item.next, 1, 0xffffffff, '新版') },
    beforeDay: date(item.beforeDay),
    afterDay: date(item.afterDay),
  };
}
