import {
  EditionBook, type CorrectionStatus, type EditionKey, type IndexedService,
} from './edition-book.js';
import { day, fail, type Mark } from '../wire/types.js';
import { running } from '../journey/display.js';

export interface Transition {
  readonly previous: EditionKey;
  readonly next: EditionKey;
  readonly beforeDay: number;
  readonly afterDay: number;
}

type Change = 'added' | 'removed' | 'renumbered' | 'stops' | 'minutes' | 'access' | 'unchanged';
export interface ServiceChange {
  readonly id: string;
  readonly previousLabel: string | null;
  readonly nextLabel: string | null;
  readonly changes: readonly Change[];
}
export interface LabelReuse {
  readonly label: string;
  readonly previousService: string;
  readonly nextService: string;
}
export interface TransitionReport {
  readonly before: { day: number; key: EditionKey; fingerprint: string };
  readonly after: { day: number; key: EditionKey; fingerprint: string };
  readonly rows: readonly ServiceChange[];
  readonly reusedLabels: readonly LabelReuse[];
  readonly disputed: readonly CorrectionStatus[];
}

function sameStations(left: readonly Mark[], right: readonly Mark[]): boolean {
  return left.length === right.length
    && left.every((station, index) => station.station === right[index].station);
}

function sameMinutes(left: readonly Mark[], right: readonly Mark[]): boolean {
  return left.every((mark, index) => mark.arrival === right[index].arrival
    && mark.departure === right[index].departure);
}

function sameAccess(left: readonly Mark[], right: readonly Mark[]): boolean {
  return left.every((mark, index) => mark.boards === right[index].boards
    && mark.alights === right[index].alights);
}

function movement(id: string, previous?: IndexedService, next?: IndexedService): ServiceChange {
  const left = previous?.frame.service;
  const right = next?.frame.service;
  const previousLabel = left?.label ?? null;
  const nextLabel = right?.label ?? null;
  const changes: Change[] = [];
  if (!left) {
    changes.push('added');
  } else if (!right) {
    changes.push('removed');
  } else {
    if (previousLabel !== nextLabel) {
      changes.push('renumbered');
    }
    if (!sameStations(left.marks, right.marks)) {
      changes.push('stops');
    } else {
      if (!sameMinutes(left.marks, right.marks)) {
        changes.push('minutes');
      }
      if (!sameAccess(left.marks, right.marks)) {
        changes.push('access');
      }
    }
  }
  if (!changes.length) {
    changes.push('unchanged');
  }
  return { id, previousLabel, nextLabel, changes };
}

function indexed(services: IndexedService[], date: number): Map<string, IndexedService> {
  const entries = new Map<string, IndexedService>();
  for (const item of services) {
    if (running(item.frame.service, date)) {
      entries.set(item.frame.service.id, item);
    }
  }
  return entries;
}

function labelReuse(left: Map<string, IndexedService>, right: Map<string, IndexedService>): LabelReuse[] {
  const nextByLabel = new Map([...right.values()].map(record => [record.frame.service.label, record.frame.service.id]));
  const result: LabelReuse[] = [];
  for (const record of left.values()) {
    const old = record.frame.service;
    const nextId = nextByLabel.get(old.label);
    if (nextId !== undefined && nextId !== old.id) {
      result.push({ label: old.label, previousService: old.id, nextService: nextId });
    }
  }
  return result.sort((a, b) => a.label.localeCompare(b.label));
}

export function compareEditions(book: EditionBook, input: Transition): TransitionReport {
  const beforeDay = day(input.beforeDay);
  const afterDay = day(input.afterDay);
  if (input.previous.issuer !== input.next.issuer || input.previous.number >= input.next.number
      || beforeDay >= afterDay) {
    fail('invalid', '只能比较同一发布单位前后两个已生效的展册');
  }
  const before = book.forDay(input.previous.issuer, beforeDay);
  const after = book.forDay(input.next.issuer, afterDay);
  if (before?.key.number !== input.previous.number || after?.key.number !== input.next.number) {
    fail('missing', '指定比较日与登记版次不对应');
  }
  const left = indexed(book.all(input.previous), beforeDay);
  const right = indexed(book.all(input.next), afterDay);
  // 争议行程不参与比较，以免把到达先后误当成换版结果
  const disputed = [
    ...book.disputes(input.previous), ...book.disputes(input.next),
  ];
  const blocked = new Set(disputed.map(item => item.service));
  const keys = [...new Set([...left.keys(), ...right.keys()])]
    .filter(id => !blocked.has(id))
    .sort();
  return {
    before: { day: beforeDay, key: before.key, fingerprint: before.fingerprint },
    after: { day: afterDay, key: after.key, fingerprint: after.fingerprint },
    rows: keys.map(id => movement(id, left.get(id), right.get(id))),
    reusedLabels: labelReuse(left, right),
    disputed,
  };
}
