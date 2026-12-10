import { contains, firstOperatingDay, overlap, type DayRange } from './calendar.js';
import { inspectEdition, type EditionInspection, type Header, type ReadableFrame } from '../wire/edition.js';
import {
  inspectCorrection, isCorrection, type CorrectionInspection,
} from '../wire/correction.js';
import { day, fail, limits, token, type Service } from '../wire/types.js';

const maximumEditions = 24;
const maximumHeldBytes = 12 * limits.packetBytes;

export interface EditionKey {
  readonly issuer: string;
  readonly number: number;
}

export interface Publication {
  readonly key: EditionKey;
  readonly starts: number;
  readonly ends: number;
  readonly fingerprint: string;
  readonly frameCount: number;
  readonly repeated: boolean;
}

export interface CorrectionPublication {
  readonly key: EditionKey;
  readonly targetFingerprint: string;
  readonly fingerprint: string;
  readonly services: readonly string[];
  readonly repeated: boolean;
}

export interface CorrectionRecord {
  readonly fingerprint: string;
  readonly services: readonly string[];
}

export type CorrectionState = 'base' | 'corrected' | 'disputed';
export interface CorrectionCandidate {
  readonly fingerprint: string;
  readonly frameDigest: string;
}
export interface CorrectionStatus {
  readonly key: EditionKey;
  readonly editionFingerprint: string;
  readonly service: string;
  readonly state: CorrectionState;
  readonly frameDigest: string;
  readonly corrections: readonly CorrectionCandidate[];
}

interface StoredCorrection {
  readonly bytes: Buffer;
  readonly inspection: CorrectionInspection;
  readonly services: ReadonlyMap<string, ReadableFrame>;
}

interface StoredEdition {
  readonly bytes: Buffer;
  readonly inspection: EditionInspection;
  readonly services: ReadonlyMap<string, ReadableFrame>;
  readonly corrections: StoredCorrection[];
}

export interface IndexedService {
  readonly edition: Header;
  readonly editionFingerprint: string;
  readonly frame: ReadableFrame;
  /** 当该行程来自已确认的精简更正时，标明更正的摘要与原册摘要。 */
  readonly correction?: { readonly fingerprint: string; readonly editionFingerprint: string };
}

function id(key: EditionKey): string {
  return `${token(key.issuer, '发布单位')}/${key.number}`;
}

function servicePeriod(service: Service): DayRange {
  return { starts: service.firstDay, ends: service.lastDay };
}

function conflicts(left: Service, right: Service): boolean {
  const shared = overlap(servicePeriod(left), servicePeriod(right));
  const mask = left.daysOfWeek & right.daysOfWeek;
  return shared !== null && mask !== 0 && firstOperatingDay(shared, mask) !== null;
}

function storedEdition(bytes: Buffer, inspection: EditionInspection): StoredEdition {
  const services = new Map<string, ReadableFrame>();
  const labels = new Map<string, ReadableFrame[]>();
  const stations = new Map<string, string>();
  for (const frame of inspection.frames) {
    if (frame.status !== 'verified') {
      fail('incomplete', '展册无法发布，有行程帧尚未核验', frame.offset);
    }
    const { service } = frame;
    if (services.has(service.id)) {
      fail('conflict', `固定行程编号重复 ${service.id}`, frame.offset);
    }
    const period = servicePeriod(service);
    if (!contains(inspection.header, period.starts) || !contains(inspection.header, period.ends)
        || firstOperatingDay(period, service.daysOfWeek) === null) {
      fail('invalid', `行程 ${service.id} 在本册没有合法的始发营业日`, frame.offset);
    }
    const sameLabel = labels.get(service.label) ?? [];
    if (sameLabel.some(other => conflicts(other.service, service))) {
      fail('conflict', `车号 ${service.label} 在同一营业日指向两趟行程`, frame.offset);
    }
    for (const mark of service.marks) {
      const known = stations.get(mark.station);
      if (known !== undefined && known !== mark.name) {
        fail('conflict', `站点简称 ${mark.station} 在同一册有不同名称`, frame.offset);
      }
      stations.set(mark.station, mark.name);
    }
    services.set(service.id, frame);
    sameLabel.push(frame);
    labels.set(service.label, sameLabel);
  }
  return { bytes, inspection, services, corrections: [] };
}

function publication(stored: StoredEdition, repeated: boolean): Publication {
  const { header, fingerprint, frames } = stored.inspection;
  return {
    key: { issuer: header.issuer, number: header.number },
    starts: header.starts,
    ends: header.ends,
    fingerprint,
    frameCount: frames.length,
    repeated,
  };
}

function selectedFrames(inspection: CorrectionInspection): Map<string, ReadableFrame> {
  const services = new Map<string, ReadableFrame>();
  for (const frame of inspection.frames) {
    if (frame.status !== 'verified') {
      fail('incomplete', `第 ${frame.index + 1} 条更正行程尚未核验`, frame.offset);
    }
    if (services.has(frame.service.id)) {
      fail('conflict', '更正来件包含重复行程编号', frame.offset);
    }
    services.set(frame.service.id, {
      index: frame.index,
      offset: frame.offset,
      length: frame.length,
      digest: frame.digest,
      status: 'verified',
      service: frame.service,
    });
  }
  return services;
}

function correctionRecord(correction: StoredCorrection): CorrectionRecord {
  return {
    fingerprint: correction.inspection.fingerprint,
    services: [...correction.services.keys()].sort(),
  };
}

type Resolution =
  | { readonly kind: 'absent' }
  | { readonly kind: 'base'; readonly frame: ReadableFrame }
  | {
    readonly kind: 'corrected';
    readonly frame: ReadableFrame;
    readonly correction: StoredCorrection;
  }
  | {
    readonly kind: 'disputed';
    readonly base: ReadableFrame;
    readonly corrections: readonly StoredCorrection[];
  };

function resolve(entry: StoredEdition, service: string): Resolution {
  const base = entry.services.get(service);
  if (!base) {
    return { kind: 'absent' };
  }
  const candidates: StoredCorrection[] = [];
  const seen = new Set<string>();
  for (const correction of entry.corrections) {
    const frame = correction.services.get(service);
    if (!frame || seen.has(frame.digest)) {
      continue;
    }
    seen.add(frame.digest);
    candidates.push(correction);
  }
  if (candidates.length === 0) {
    return { kind: 'base', frame: base };
  }
  if (candidates.length === 1) {
    const [correction] = candidates;
    const frame = correction.services.get(service);
    if (frame) {
      return { kind: 'corrected', frame, correction };
    }
  }
  return {
    kind: 'disputed',
    base,
    corrections: candidates.sort((a, b) => a.inspection.fingerprint.localeCompare(b.inspection.fingerprint)),
  };
}

function allServiceFrames(entry: StoredEdition, exclude: ReadonlySet<string>): Service[] {
  const result: Service[] = [];
  for (const serviceId of entry.services.keys()) {
    if (exclude.has(serviceId)) {
      continue;
    }
    const resolved = resolve(entry, serviceId);
    if (resolved.kind === 'absent') {
      continue;
    }
    // 争议行程按原册内容核对，避免把尚未确认的更正当作既有事实
    result.push((resolved.kind === 'disputed' ? resolved.base : resolved.frame).service);
  }
  return result;
}

function checkCorrected(entry: StoredEdition, correction: StoredCorrection): void {
  const corrected = correction.services;
  const header = entry.inspection.header;
  const replaced = new Set(corrected.keys());
  for (const frame of corrected.values()) {
    const service = frame.service;
    if (!entry.services.has(service.id)) {
      fail('missing', `更正只能替换原册已有行程 ${service.id}`, frame.offset);
    }
    const period = servicePeriod(service);
    if (!contains(header, period.starts) || !contains(header, period.ends)
        || firstOperatingDay(period, service.daysOfWeek) === null) {
      fail('invalid', `更正后的行程 ${service.id} 在本册没有合法的始发营业日`, frame.offset);
    }
    const others = allServiceFrames(entry, replaced);
    for (const other of others) {
      if (other.label === service.label && conflicts(other, service)) {
        fail('conflict', `更正后的车号 ${service.label} 在同一营业日指向两趟行程`, frame.offset);
      }
    }
    const otherStations = new Map<string, string>();
    for (const other of others) {
      for (const mark of other.marks) {
        const known = otherStations.get(mark.station);
        if (known !== undefined && known !== mark.name) {
          fail('conflict', `原册站点简称 ${mark.station} 有歧义，无法核对更正`, frame.offset);
        }
        otherStations.set(mark.station, mark.name);
      }
    }
    for (const mark of service.marks) {
      const known = otherStations.get(mark.station);
      if (known !== undefined && known !== mark.name) {
        fail('conflict', `更正后的站点简称 ${mark.station} 与其他行程的站名不一致`, frame.offset);
      }
    }
  }
}

export class EditionBook {
  private readonly editions = new Map<string, StoredEdition>();
  private heldBytes = 0;

  publish(bytes: Buffer): Publication {
    const inspection = inspectEdition(bytes);
    const key = id(inspection.header);
    const previous = this.editions.get(key);
    if (previous) {
      if (previous.inspection.fingerprint !== inspection.fingerprint) {
        fail('conflict', '相同版次已保存其他内容');
      }
      return publication(previous, true);
    }
    if (this.editions.size >= maximumEditions || this.heldBytes + bytes.length > maximumHeldBytes) {
      fail('limit', '值守台可同时保存的展册已达上限');
    }
    for (const entry of this.editions.values()) {
      const earlier = entry.inspection.header;
      if (earlier.issuer !== inspection.header.issuer) {
        continue;
      }
      if (overlap(earlier, inspection.header)) {
        fail('conflict', '同一发布单位的版次有效期重叠');
      }
      if ((earlier.number < inspection.header.number) !== (earlier.starts < inspection.header.starts)) {
        fail('conflict', '版次顺序与公开生效顺序相矛盾');
      }
    }
    const stored = storedEdition(Buffer.from(bytes), inspection);
    this.editions.set(key, stored);
    this.heldBytes += bytes.length;
    return publication(stored, false);
  }

  /**
   * 收录一份精简更正来件。来件只能作用于其目录所指明的原册；同一原册上
   * 同一行程的相同更正重传不增计数，不同更正同时保留为争议而不擅自选用。
   */
  applyCorrection(bytes: Buffer): CorrectionPublication {
    if (!isCorrection(bytes)) {
      fail('invalid', '不是精简更正来件');
    }
    const inspection = inspectCorrection(bytes);
    const key = { issuer: inspection.target.issuer, number: inspection.target.number };
    const entry = this.editions.get(id(key));
    if (!entry) {
      fail('missing', `找不到更正所指明的原册 ${key.issuer}/${key.number}`);
    }
    if (entry.inspection.fingerprint !== inspection.target.fingerprint) {
      fail('mismatch',
        `更正绑定原册 ${key.issuer}/${key.number} 摘要 ${inspection.target.fingerprint}，`
        + `与保存的整册 ${entry.inspection.fingerprint} 不符`);
    }
    if (bytes.length >= entry.bytes.length) {
      fail('limit', '更正来件应小于所更正的整册');
    }
    const services = selectedFrames(inspection);
    const stored: StoredCorrection = {
      bytes: Buffer.from(bytes),
      inspection,
      services,
    };
    checkCorrected(entry, stored);
    const repeated = entry.corrections.some(existing => {
      if (existing.inspection.fingerprint === inspection.fingerprint) {
        return true;
      }
      if (existing.services.size !== services.size) {
        return false;
      }
      for (const [serviceId, frame] of services) {
        if (existing.services.get(serviceId)?.digest !== frame.digest) {
          return false;
        }
      }
      return true;
    });
    const result: CorrectionPublication = {
      key,
      targetFingerprint: inspection.target.fingerprint,
      fingerprint: inspection.fingerprint,
      services: [...services.keys()].sort(),
      repeated,
    };
    if (repeated) {
      return result;
    }
    if (this.heldBytes + bytes.length > maximumHeldBytes) {
      fail('limit', '值守台可同时保存的来件已达上限');
    }
    entry.corrections.push(stored);
    this.heldBytes += bytes.length;
    return result;
  }

  corrections(key: EditionKey): CorrectionRecord[] {
    return this.entry(key).corrections.map(correctionRecord);
  }

  correctionStatus(key: EditionKey, serviceId: string): CorrectionStatus {
    const entry = this.entry(key);
    const service = token(serviceId, '固定行程编号');
    const resolved = resolve(entry, service);
    if (resolved.kind === 'absent') {
      fail('missing', `原册 ${key.issuer}/${key.number} 没有这趟行程`);
    }
    const base = resolved.kind === 'base' || resolved.kind === 'corrected'
      ? resolved.frame
      : resolved.base;
    const corrections: CorrectionCandidate[] = [];
    if (resolved.kind === 'disputed') {
      for (const correction of resolved.corrections) {
        const frame = correction.services.get(service);
        if (frame) {
          corrections.push({ fingerprint: correction.inspection.fingerprint, frameDigest: frame.digest });
        }
      }
    }
    return {
      key,
      editionFingerprint: entry.inspection.fingerprint,
      service,
      state: resolved.kind,
      frameDigest: base.digest,
      corrections,
    };
  }

  list(issuer?: string): Publication[] {
    if (issuer !== undefined) {
      token(issuer, '发布单位');
    }
    return Array.from(this.editions.values())
      .filter(entry => issuer === undefined || entry.inspection.header.issuer === issuer)
      .map(entry => publication(entry, false))
      .sort((left, right) => left.key.issuer.localeCompare(right.key.issuer) || left.starts - right.starts);
  }

  forDay(issuer: string, origin: number): Publication | null {
    token(issuer, '发布单位');
    day(origin);
    for (const entry of this.editions.values()) {
      const header = entry.inspection.header;
      if (header.issuer === issuer && contains(header, origin)) {
        return publication(entry, false);
      }
    }
    return null;
  }

  private entry(key: EditionKey): StoredEdition {
    const existing = this.editions.get(id(key));
    if (!existing) {
      fail('missing', '找不到指定冻结版次');
    }
    return existing;
  }

  private indexed(entry: StoredEdition, frame: ReadableFrame, correction?: StoredCorrection): IndexedService {
    return structuredClone({
      edition: entry.inspection.header,
      editionFingerprint: entry.inspection.fingerprint,
      frame,
      ...(correction
        ? { correction: { fingerprint: correction.inspection.fingerprint, editionFingerprint: entry.inspection.fingerprint } }
        : {}),
    });
  }

  forService(key: EditionKey, serviceId: string): IndexedService | null {
    const entry = this.entry(key);
    const resolved = resolve(entry, token(serviceId, '固定行程编号'));
    if (resolved.kind === 'absent') {
      return null;
    }
    if (resolved.kind === 'disputed') {
      const names = resolved.corrections.map(item => item.inspection.fingerprint).join(', ');
      fail('conflict',
        `行程 ${serviceId} 在原册 ${key.issuer}/${key.number}（摘要 ${entry.inspection.fingerprint}）`
        + `收到多份不同更正（${names}），需核对后再办理`);
    }
    if (resolved.kind === 'corrected') {
      return this.indexed(entry, resolved.frame, resolved.correction);
    }
    return this.indexed(entry, resolved.frame);
  }

  forLabel(key: EditionKey, label: string): IndexedService[] {
    const entry = this.entry(key);
    const wanted = token(label, '展签车号', 18);
    const found: IndexedService[] = [];
    for (const serviceId of entry.services.keys()) {
      const resolved = resolve(entry, serviceId);
      if (resolved.kind === 'absent' || resolved.kind === 'disputed') {
        continue;
      }
      if (resolved.frame.service.label !== wanted) {
        continue;
      }
      found.push(this.indexed(entry, resolved.frame, resolved.kind === 'corrected' ? resolved.correction : undefined));
    }
    return found;
  }

  all(key: EditionKey): IndexedService[] {
    const entry = this.entry(key);
    const result: IndexedService[] = [];
    for (const serviceId of entry.services.keys()) {
      const resolved = resolve(entry, serviceId);
      if (resolved.kind === 'absent' || resolved.kind === 'disputed') {
        continue;
      }
      result.push(this.indexed(entry, resolved.frame, resolved.kind === 'corrected' ? resolved.correction : undefined));
    }
    return result;
  }

  /** 列出被不同更正同时涉及、暂不能办理的行程及其原册身份。 */
  disputes(key: EditionKey): CorrectionStatus[] {
    const entry = this.entry(key);
    const result: CorrectionStatus[] = [];
    for (const serviceId of entry.services.keys()) {
      const resolved = resolve(entry, serviceId);
      if (resolved.kind === 'disputed') {
        result.push(this.correctionStatus(key, serviceId));
      }
    }
    return result;
  }

  source(key: EditionKey): Buffer {
    return Buffer.from(this.entry(key).bytes);
  }

  correctionSource(key: EditionKey, fingerprint: string): Buffer {
    const entry = this.entry(key);
    const found = entry.corrections.find(item => item.inspection.fingerprint === fingerprint);
    if (!found) {
      fail('missing', '找不到指定更正来件');
    }
    return Buffer.from(found.bytes);
  }
}
