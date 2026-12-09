import { contains, firstOperatingDay, overlap, range, type DayRange } from './calendar.js';
import { inspectEdition, type EditionInspection, type Header, type ReadableFrame } from '../wire/edition.js';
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

interface StoredEdition {
  readonly bytes: Buffer;
  readonly inspection: EditionInspection;
  readonly services: ReadonlyMap<string, ReadableFrame>;
  readonly labels: ReadonlyMap<string, readonly ReadableFrame[]>;
}

export interface IndexedService {
  readonly edition: Header;
  readonly editionFingerprint: string;
  readonly frame: ReadableFrame;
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
  return { bytes, inspection, services, labels };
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

  private indexed(entry: StoredEdition, frame: ReadableFrame): IndexedService {
    return structuredClone({
      edition: entry.inspection.header,
      editionFingerprint: entry.inspection.fingerprint,
      frame,
    });
  }

  forService(key: EditionKey, serviceId: string): IndexedService | null {
    const entry = this.entry(key);
    const frame = entry.services.get(token(serviceId, '固定行程编号'));
    return frame ? this.indexed(entry, frame) : null;
  }

  forLabel(key: EditionKey, label: string): IndexedService[] {
    const entry = this.entry(key);
    const found = entry.labels.get(token(label, '展签车号', 18)) ?? [];
    return found.map(frame => this.indexed(entry, frame));
  }

  all(key: EditionKey): IndexedService[] {
    const entry = this.entry(key);
    return [...entry.services.values()].map(frame => this.indexed(entry, frame));
  }

  source(key: EditionKey): Buffer {
    return Buffer.from(this.entry(key).bytes);
  }
}
