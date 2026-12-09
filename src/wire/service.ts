import { Reader, Writer } from './bytes.js';
import {
  boundedInt, day, fail, limits, readable, token,
  type Mark, type Service,
} from './types.js';

const absent = 0xffff;
const boardBit = 1;
const alightBit = 2;
const markBits = boardBit | alightBit;

function offset(value: number | null): number | null {
  return value === null ? null : boundedInt(value, 0, limits.maximumOffset, '到离分钟');
}

function checkBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    fail('invalid', `${label} 应是布尔值`);
  }
  return value;
}

function checkMark(mark: Mark, index: number, total: number, prior: number): number {
  const first = index === 0;
  const last = index === total - 1;
  token(mark.station, '站点简称');
  readable(mark.name, '展台名称');
  const arrival = offset(mark.arrival);
  const departure = offset(mark.departure);
  const boards = checkBoolean(mark.boards, '可上车');
  const alights = checkBoolean(mark.alights, '可下车');
  if (first !== (arrival === null) || last !== (departure === null)) {
    fail('invalid', '首末站到离分钟缺失情况不相符');
  }
  if ((first && (!boards || alights)) || (last && (boards || !alights))) {
    fail('invalid', '首末站的上下车标记不合规');
  }
  const next = arrival ?? departure;
  if (next === null || next <= prior) {
    fail('invalid', '同一行程中的后续站必须在前一站离开之后到达');
  }
  if (arrival !== null && departure !== null && arrival > departure) {
    fail('invalid', '车站离开时间早于到达');
  }
  const dwell = departure !== null && arrival !== null ? departure - arrival : 0;
  if (!first && !last && dwell === 0 && (boards || alights)) {
    fail('invalid', '未停留的中间站不能供旅客上下车');
  }
  return departure ?? next;
}

export function checkService(service: Service): void {
  token(service.id, '固定行程编号');
  token(service.label, '展签车号', 18);
  const firstDay = day(service.firstDay);
  const lastDay = day(service.lastDay);
  if (firstDay > lastDay) {
    fail('invalid', '行程有效日倒置');
  }
  boundedInt(service.daysOfWeek, 1, 127, '营业日位图');
  boundedInt(service.marks.length, 2, limits.marks, '站点数');
  let previous = -1;
  const names = new Map<string, string>();
  for (const [index, mark] of service.marks.entries()) {
    previous = checkMark(mark, index, service.marks.length, previous);
    const known = names.get(mark.station);
    if (known !== undefined && known !== mark.name) {
      fail('conflict', '同一行程内相同站点简称对应多个名称');
    }
    names.set(mark.station, mark.name);
  }
}

function writeMark(writer: Writer, mark: Mark): void {
  const flags = (mark.boards ? boardBit : 0) | (mark.alights ? alightBit : 0);
  writer.text(mark.station, 24)
    .text(mark.name, 96)
    .u16(mark.arrival ?? absent)
    .u16(mark.departure ?? absent)
    .u8(flags);
}

export function encodeService(service: Service): Buffer {
  checkService(service);
  const writer = new Writer(limits.frameBytes);
  writer.text(service.id, 24).text(service.label, 18)
    .u16(service.firstDay).u16(service.lastDay).u8(service.daysOfWeek)
    .u8(service.marks.length);
  for (const mark of service.marks) {
    writeMark(writer, mark);
  }
  return writer.finish();
}

function readMark(reader: Reader): Mark {
  const station = reader.text('站点简称', 24);
  const name = reader.text('展台名称', 96);
  const arrive = reader.u16();
  const leave = reader.u16();
  const flags = reader.u8();
  if (flags & ~markBits) {
    fail('invalid', '上下车标记包含未定义位', reader.position - 1);
  }
  return {
    station,
    name,
    arrival: arrive === absent ? null : arrive,
    departure: leave === absent ? null : leave,
    boards: Boolean(flags & boardBit),
    alights: Boolean(flags & alightBit),
  };
}

export function decodeService(payload: Buffer, base = 0): Service {
  if (payload.length > limits.frameBytes) {
    fail('limit', '行程帧超过允许大小', base);
  }
  const reader = new Reader(payload, base);
  const id = reader.text('固定行程编号', 24);
  const label = reader.text('展签车号', 18);
  const firstDay = reader.u16();
  const lastDay = reader.u16();
  const daysOfWeek = reader.u8();
  const count = reader.u8();
  boundedInt(count, 2, limits.marks, '站点数');
  const marks: Mark[] = [];
  for (let i = 0; i < count; i += 1) {
    marks.push(readMark(reader));
  }
  reader.end();
  const service = { id, label, firstDay, lastDay, daysOfWeek, marks };
  checkService(service);
  return service;
}
