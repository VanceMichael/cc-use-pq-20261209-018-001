import { inspectEdition, type EditionInspection } from './edition.js';
import { hexDigest } from './bytes.js';
import { boundedInt, fail, token, type Service } from './types.js';

export interface RecordSelection {
  readonly service: string;
  readonly fingerprint?: string;
}

export interface FrameEvidence {
  readonly bytes: Buffer;
  readonly service: Service;
  readonly edition: number;
  readonly packetFingerprint: string;
  readonly frameFingerprint: string;
  readonly start: number;
  readonly end: number;
}
export interface RecoverySurvey {
  readonly issuer: string;
  readonly edition: number;
  readonly source: string;
  readonly totalBytes: number;
  readonly readable: number;
  readonly damaged: number;
  readonly untrusted: readonly { index: number; start: number; end: number; reason: string }[];
}

function damage(inspection: EditionInspection): RecoverySurvey['untrusted'] {
  return inspection.frames.flatMap(frame => {
    if (frame.status === 'verified') {
      return [];
    }
    return [{
      index: frame.index, start: frame.offset, end: frame.offset + frame.length, reason: frame.kind,
    }];
  });
}

export function survey(bytes: Buffer): RecoverySurvey {
  const inspection = inspectEdition(bytes);
  const untrusted = damage(inspection);
  return {
    issuer: inspection.header.issuer,
    edition: inspection.header.number,
    source: inspection.fingerprint,
    totalBytes: inspection.totalBytes,
    readable: inspection.frames.length - untrusted.length,
    damaged: untrusted.length,
    untrusted,
  };
}

export function extractFrame(bytes: Buffer, selection: RecordSelection): FrameEvidence {
  const id = token(selection.service, '固定行程编号');
  const inspection = inspectEdition(bytes);
  if (selection.fingerprint !== undefined && selection.fingerprint !== inspection.fingerprint) {
    fail('mismatch', '需要定位的来件与登记摘要不符');
  }
  const matches = inspection.frames.filter(x => x.status === 'verified' && x.service.id === id);
  if (matches.length !== 1) {
    fail(matches.length > 1 ? 'conflict' : 'missing', '不能唯一定位完整的行程记录');
  }
  const [entry] = matches;
  if (entry.status !== 'verified') {
    fail('incomplete', '行程未验证');
  }
  const start = boundedInt(entry.offset, 0, bytes.length - 1, '行程帧位置');
  const end = start + entry.length;
  const payload = Buffer.from(bytes.subarray(start, end));
  const fingerprint = hexDigest(payload);
  if (fingerprint !== entry.digest) {
    fail('checksum', '提取内容与原目录核验结果不符');
  }
  return {
    bytes: payload,
    service: entry.service,
    edition: inspection.header.number,
    packetFingerprint: inspection.fingerprint,
    frameFingerprint: fingerprint,
    start,
    end,
  };
}
