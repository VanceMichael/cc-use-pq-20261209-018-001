import { Reader, Writer, digest, digestSize, hexDigest, sameDigest } from './bytes.js';
import { decodeService, encodeService } from './service.js';
import {
  ExhibitFault, boundedInt, fail, limits, token,
  type Edition, type Service,
} from './types.js';

const magic = Buffer.from('XCRT');
const formatVersion = 1;
export const correctionEntryBytes = 4 + digestSize;

export interface CorrectionTarget {
  /** 发布单位，与发件时所依据的整册一致。 */
  readonly issuer: string;
  /** 整册版次。 */
  readonly number: number;
  /** 整册完整字节的 SHA-256 摘要（小写十六进制）。 */
  readonly fingerprint: string;
}

export interface Correction {
  readonly target: CorrectionTarget;
  /** 更正后的完整行程帧；只替换同编号的既有行程。 */
  readonly services: readonly Service[];
}

export interface VerifiedCorrectionFrame {
  readonly index: number;
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
  readonly status: 'verified';
  readonly service: Service;
}
export interface DamagedCorrectionFrame {
  readonly index: number;
  readonly offset: number;
  readonly length: number;
  readonly digest: string;
  readonly status: 'damaged';
  readonly kind: ExhibitFault['kind'];
  readonly detail: string;
}
export type CorrectionFrame = VerifiedCorrectionFrame | DamagedCorrectionFrame;

export interface CorrectionInspection {
  readonly target: CorrectionTarget;
  readonly fingerprint: string;
  readonly totalBytes: number;
  readonly frames: readonly CorrectionFrame[];
}

function fingerprint(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    fail('invalid', '来源整册摘要应为 64 位小写十六进制');
  }
  return value;
}

function header(target: CorrectionTarget): void {
  token(target.issuer, '发布单位');
  boundedInt(target.number, 1, 0xffffffff, '版次');
  fingerprint(target.fingerprint);
}

function writeDirectory(correction: Correction, frames: readonly Buffer[]): Buffer {
  const writer = new Writer(limits.packetBytes);
  writer.text(correction.target.issuer, 24)
    .u32(correction.target.number)
    .push(Buffer.from(correction.target.fingerprint, 'hex'))
    .u16(frames.length);
  for (const frame of frames) {
    writer.u32(frame.length).push(digest(frame));
  }
  return writer.finish();
}

/**
 * 编码一份精简更正来件。来件只携带更正后的行程帧，并通过整册完整摘要
 * 绑定到发件时所指明的那一册，不携带原册副本。
 */
export function encodeCorrection(correction: Correction): Buffer {
  header(correction.target);
  boundedInt(correction.services.length, 1, limits.services, '更正行程数量');
  const ids = new Set<string>();
  const frames: Buffer[] = [];
  for (const service of correction.services) {
    if (ids.has(service.id)) {
      fail('conflict', '同一份更正不能重复包含相同行程编号');
    }
    ids.add(service.id);
    frames.push(encodeService(service));
  }
  const directory = writeDirectory(correction, frames);
  const writer = new Writer(limits.packetBytes);
  writer.push(magic).u8(formatVersion).u8(0).u32(directory.length)
    .push(digest(directory)).push(directory);
  for (const frame of frames) {
    writer.push(frame);
  }
  return writer.finish();
}

export function isCorrection(bytes: Buffer): boolean {
  return bytes.length >= magic.length && bytes.subarray(0, magic.length).equals(magic);
}

function readProtectedDirectory(reader: Reader): {
  target: CorrectionTarget;
  frameSizes: number[];
  hashes: Buffer[];
} {
  reader.magic(magic);
  reader.version(formatVersion);
  if (reader.u8() !== 0) {
    fail('invalid', '更正来件开头有未定义的标记', reader.position - 1);
  }
  const directoryLength = reader.u32();
  const maxDirectory = 1 + 24 + 4 + digestSize + 2 + limits.services * correctionEntryBytes;
  if (directoryLength > maxDirectory) {
    fail('limit', '更正来件目录超出大小限制', reader.position - 4);
  }
  const expected = reader.take(digestSize);
  const start = reader.position;
  const bytes = reader.take(directoryLength);
  if (!sameDigest(expected, digest(bytes))) {
    fail('checksum', '更正来件目录校验失败，无法识别帧位置', start);
  }
  const directory = new Reader(bytes, start);
  const target: CorrectionTarget = {
    issuer: directory.text('发布单位', 24),
    number: boundedInt(directory.u32(), 1, 0xffffffff, '版次'),
    fingerprint: directory
      .take(digestSize)
      .toString('hex'),
  };
  header(target);
  const count = boundedInt(directory.u16(), 1, limits.services, '更正行程数量');
  const frameSizes: number[] = [];
  const hashes: Buffer[] = [];
  for (let i = 0; i < count; i += 1) {
    frameSizes.push(boundedInt(directory.u32(), 1, limits.frameBytes, '行程帧长度'));
    hashes.push(directory.take(digestSize));
  }
  directory.end();
  return { target, frameSizes, hashes };
}

function readFrame(reader: Reader, index: number, length: number, expected: Buffer): CorrectionFrame {
  const location = { index, offset: reader.position, length, digest: expected.toString('hex') };
  const frame = reader.take(length);
  if (!sameDigest(digest(frame), expected)) {
    return { ...location, status: 'damaged', kind: 'checksum', detail: '更正行程帧校验失败' };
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

export function inspectCorrection(bytes: Buffer): CorrectionInspection {
  if (bytes.length > limits.packetBytes) {
    fail('limit', '更正来件大于允许大小');
  }
  const reader = new Reader(bytes);
  const { target, frameSizes, hashes } = readProtectedDirectory(reader);
  const declared = frameSizes.reduce((total, size) => total + size, 0);
  if (reader.remaining < declared) {
    fail('truncated', '实际更正来件不足以容纳目录声明的全部行程', reader.position);
  }
  if (reader.remaining > declared) {
    fail('trailing', '更正目录中没有登记来件末尾的额外字节', reader.position + declared);
  }
  const frames = frameSizes.map((length, i) => readFrame(reader, i, length, hashes[i]));
  reader.end();
  return { target, fingerprint: hexDigest(bytes), totalBytes: bytes.length, frames };
}

export function intactCorrection(bytes: Buffer): Correction {
  const inspection = inspectCorrection(bytes);
  const services: Service[] = [];
  const ids = new Set<string>();
  for (const frame of inspection.frames) {
    if (frame.status === 'damaged') {
      fail('incomplete', `第 ${frame.index + 1} 条更正行程无法核验`, frame.offset);
    }
    if (ids.has(frame.service.id)) {
      fail('conflict', '更正来件包含重复行程编号', frame.offset);
    }
    ids.add(frame.service.id);
    services.push(frame.service);
  }
  return { target: inspection.target, services };
}

/** 从一份完整原册生成绑定该整册的更正目标。 */
export function targetOf(edition: Edition, source: Buffer): CorrectionTarget {
  return { issuer: edition.issuer, number: edition.number, fingerprint: hexDigest(source) };
}
