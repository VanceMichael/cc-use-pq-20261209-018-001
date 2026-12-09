import { Reader, Writer, digest, digestSize, hexDigest, sameDigest } from './bytes.js';
import { decodeService, encodeService } from './service.js';
import { ExhibitFault, boundedInt, day, fail, limits, token, type Edition, type Service } from './types.js';

const magic = Buffer.from('XTIM');
const version = 1;
export const directoryEntryBytes = 4 + digestSize;
export interface Header {
  readonly number: number;
  readonly issuer: string;
  readonly starts: number;
  readonly ends: number;
}
export interface FrameLocation {
  readonly index: number;
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
}
export interface ReadableFrame extends FrameLocation {
  readonly status: 'verified';
  readonly service: Service;
}
export interface DamagedFrame extends FrameLocation {
  readonly status: 'damaged';
  readonly kind: ExhibitFault['kind'];
  readonly detail: string;
}
export type Frame = ReadableFrame | DamagedFrame;
export interface EditionInspection {
  readonly header: Header;
  readonly fingerprint: string;
  readonly totalBytes: number;
  readonly frames: readonly Frame[];
}

function validateHeader(header: Header): void {
  boundedInt(header.number, 1, 0xffffffff, '版次');
  token(header.issuer, '发布单位');
  day(header.starts);
  day(header.ends);
  if (header.starts > header.ends) {
    fail('invalid', '展册的生效区间倒置');
  }
}

function writeDirectory(edition: Edition, frames: readonly Buffer[]): Buffer {
  const writer = new Writer(limits.packetBytes);
  writer.u32(edition.number)
    .text(edition.issuer, 24)
    .u16(edition.starts)
    .u16(edition.ends)
    .u16(frames.length);
  for (const frame of frames) {
    writer.u32(frame.length).push(digest(frame));
  }
  return writer.finish();
}

export function encodeEdition(edition: Edition): Buffer {
  validateHeader(edition);
  boundedInt(edition.services.length, 1, limits.services, '行程数量');
  const ids = new Set<string>();
  let expected = 0;
  const frames: Buffer[] = [];
  for (const service of edition.services) {
    if (ids.has(service.id)) {
      fail('conflict', '同一册不能同时拥有多个相同行程编号');
    }
    const frame = encodeService(service);
    expected += frame.length + directoryEntryBytes;
    if (expected > limits.packetBytes) {
      fail('limit', '来件总大小超限');
    }
    ids.add(service.id);
    frames.push(frame);
  }
  const directory = writeDirectory(edition, frames);
  const writer = new Writer(limits.packetBytes);
  writer.push(magic).u8(version).u8(0).u32(directory.length)
    .push(digest(directory)).push(directory);
  for (const frame of frames) {
    writer.push(frame);
  }
  return writer.finish();
}

function readProtectedDirectory(reader: Reader): { header: Header; frameSizes: number[]; hashes: Buffer[] } {
  reader.magic(magic);
  reader.version(version);
  if (reader.u8() !== 0) {
    fail('invalid', '来件开头有未定义的标记', reader.position - 1);
  }
  const directoryLength = reader.u32();
  const maxDirectory = 4 + 1 + 24 + 2 + 2 + 2 + limits.services * directoryEntryBytes;
  if (directoryLength > maxDirectory) {
    fail('limit', '来件目录超出大小限制', reader.position - 4);
  }
  const expected = reader.take(digestSize);
  const start = reader.position;
  const bytes = reader.take(directoryLength);
  if (!sameDigest(expected, digest(bytes))) {
    fail('checksum', '来件目录校验失败，无法识别帧位置', start);
  }
  const directory = new Reader(bytes, start);
  const header = {
    number: directory.u32(),
    issuer: directory.text('发布单位', 24),
    starts: directory.u16(),
    ends: directory.u16(),
  };
  validateHeader(header);
  const count = boundedInt(directory.u16(), 1, limits.services, '行程数量');
  const frameSizes: number[] = [];
  const hashes: Buffer[] = [];
  for (let i = 0; i < count; i += 1) {
    frameSizes.push(boundedInt(directory.u32(), 1, limits.frameBytes, '行程帧长度'));
    hashes.push(directory.take(digestSize));
  }
  directory.end();
  return { header, frameSizes, hashes };
}

function readFrame(reader: Reader, index: number, length: number, expected: Buffer): Frame {
  const location = { index, offset: reader.position, length, digest: expected.toString('hex') };
  const frame = reader.take(length);
  if (!sameDigest(digest(frame), expected)) {
    return { ...location, status: 'damaged', kind: 'checksum', detail: '独立行程帧校验失败' };
  }
  try {
    return { ...location, status: 'verified', service: decodeService(frame, location.offset) };
  } catch (error) {
    if (!(error instanceof ExhibitFault)) {
      throw error;
    }
    return { ...location, status: 'damaged', kind: error.kind, detail: error.message };
  }
}

export function inspectEdition(bytes: Buffer): EditionInspection {
  if (bytes.length > limits.packetBytes) {
    fail('limit', '来件大于允许大小');
  }
  const reader = new Reader(bytes);
  const { header, frameSizes, hashes } = readProtectedDirectory(reader);
  const declared = frameSizes.reduce((total, size) => total + size, 0);
  if (reader.remaining < declared) {
    fail('truncated', '实际来件不足以容纳目录声明的全部行程', reader.position);
  }
  if (reader.remaining > declared) {
    fail('trailing', '目录中没有登记来件末尾的额外字节', reader.position + declared);
  }
  const frames = frameSizes.map((length, i) => readFrame(reader, i, length, hashes[i]));
  reader.end();
  return { header, fingerprint: hexDigest(bytes), totalBytes: bytes.length, frames };
}

export function intactEdition(bytes: Buffer): Edition {
  const inspection = inspectEdition(bytes);
  const services: Service[] = [];
  for (const frame of inspection.frames) {
    if (frame.status === 'damaged') {
      fail('incomplete', `第 ${frame.index + 1} 条行程无法核验`, frame.offset);
    }
    services.push(frame.service);
  }
  return { ...inspection.header, services };
}
