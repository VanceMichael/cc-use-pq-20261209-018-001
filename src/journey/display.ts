import { absolute, clock, minutesPerDay, onServiceDay, operates, type Clock } from '../catalog/calendar.js';
import { EditionBook, type CorrectionStatus, type EditionKey, type IndexedService } from '../catalog/edition-book.js';
import { boundedInt, day, fail, limits, token, type Mark, type Service } from '../wire/types.js';

export interface Window {
  readonly issuer: string;
  readonly from: string;
  readonly to: string;
  readonly earliest: Clock;
  readonly latest: Clock;
  readonly label?: string;
  readonly limit?: number;
}

export interface SelectedJourney {
  readonly stableService: string;
  readonly printedLabel: string;
  readonly origin: number;
  readonly edition: EditionKey;
  readonly editionFingerprint: string;
  /** 若该行程已按精简更正换版，则为所用更正来件的摘要。 */
  readonly correctionFingerprint?: string;
  readonly source: { readonly index: number; readonly offset: number; readonly length: number; readonly digest: string };
  readonly boarding: Visit<'departure'>;
  readonly alighting: Visit<'arrival'>;
  readonly durationMinutes: number;
}

type Visit<T extends string> = {
  readonly station: string;
  readonly name: string;
  readonly stopIndex: number;
} & Record<T, Clock>;

export interface WindowResult {
  readonly total: number;
  readonly entries: readonly SelectedJourney[];
  readonly editionNumbers: readonly number[];
  /** 因收到多份不同更正而暂不能办理的行程，标明其所属原册。 */
  readonly disputed: readonly CorrectionStatus[];
}

export function running(service: Service, origin: number): boolean {
  return origin >= service.firstDay && origin <= service.lastDay
    && operates(service.daysOfWeek, origin);
}

function locate(visit: Mark, stopIndex: number): { station: string; name: string; stopIndex: number } {
  return { station: visit.station, name: visit.name, stopIndex };
}

function result(row: IndexedService, origin: number, left: number, right: number): SelectedJourney {
  const { frame, edition, editionFingerprint } = row;
  const { service } = frame;
  const board = service.marks[left];
  const alight = service.marks[right];
  if (board.departure === null || alight.arrival === null || !board.boards || !alight.alights) {
    fail('invalid', '该行程站点不能办理上车或下车');
  }
  return {
    stableService: service.id,
    printedLabel: service.label,
    origin,
    edition: { issuer: edition.issuer, number: edition.number },
    editionFingerprint,
    ...(row.correction ? { correctionFingerprint: row.correction.fingerprint } : {}),
    source: { index: frame.index, offset: frame.offset, length: frame.length, digest: frame.digest },
    boarding: { ...locate(board, left), departure: onServiceDay(origin, board.departure) },
    alighting: { ...locate(alight, right), arrival: onServiceDay(origin, alight.arrival) },
    durationMinutes: alight.arrival - board.departure,
  };
}

const maximumWindow = 3 * minutesPerDay;
const maximumResults = 200;
const lookBehind = Math.ceil(limits.maximumOffset / minutesPerDay);

interface NormalizedWindow {
  readonly issuer: string;
  readonly from: string;
  readonly to: string;
  readonly earliest: Clock;
  readonly latest: Clock;
  readonly label?: string;
  readonly limit: number;
}

export function checkedWindow(raw: Window): NormalizedWindow {
  const issuer = token(raw.issuer, '发布单位');
  const from = token(raw.from, '上车站');
  const to = token(raw.to, '下车站');
  if (from === to) {
    fail('invalid', '上车和下车站不可相同');
  }
  const earliest = clock(raw.earliest);
  const latest = clock(raw.latest);
  const elapsed = absolute(latest) - absolute(earliest);
  if (elapsed < 0 || elapsed > maximumWindow) {
    fail('invalid', '展台查询时间窗倒置或超过三日');
  }
  const limit = raw.limit === undefined ? 40 : boundedInt(raw.limit, 1, maximumResults, '返回数量');
  const label = raw.label === undefined ? {} : { label: token(raw.label, '展签车号', 18) };
  return { issuer, from, to, earliest, latest, limit, ...label };
}

function lowerOrder(left: SelectedJourney, right: SelectedJourney): number {
  return absolute(left.boarding.departure) - absolute(right.boarding.departure)
    || absolute(left.alighting.arrival) - absolute(right.alighting.arrival)
    || left.stableService.localeCompare(right.stableService)
    || left.boarding.stopIndex - right.boarding.stopIndex
    || left.edition.number - right.edition.number;
}

class OrderedJourneys {
  readonly items: SelectedJourney[] = [];
  total = 0;

  constructor(private readonly maximum: number) {}

  add(item: SelectedJourney): void {
    this.total += 1;
    let first = 0;
    let last = this.items.length;
    while (first < last) {
      const middle = first + Math.floor((last - first) / 2);
      if (lowerOrder(item, this.items[middle]) < 0) {
        last = middle;
      } else {
        first = middle + 1;
      }
    }
    if (first < this.maximum) {
      this.items.splice(first, 0, item);
      if (this.items.length > this.maximum) {
        this.items.pop();
      }
    }
  }
}

function fromService(
  indexed: IndexedService,
  origin: number,
  window: NormalizedWindow,
  selected: OrderedJourneys,
): void {
  const { service } = indexed.frame;
  if (!running(service, origin)) {
    return;
  }
  const min = absolute(window.earliest) - origin * minutesPerDay;
  const max = absolute(window.latest) - origin * minutesPerDay;
  let destination = -1;
  for (let index = service.marks.length - 1; index >= 0; index -= 1) {
    const mark = service.marks[index];
    if (mark.alights && mark.station === window.to) {
      destination = index;
    }
    if (destination > index && mark.boards && mark.station === window.from
        && mark.departure !== null && mark.departure >= min && mark.departure <= max) {
      selected.add(result(indexed, origin, index, destination));
    }
  }
}

export function findJourneys(book: EditionBook, input: Window): WindowResult {
  const window = checkedWindow(input);
  const ranked = new OrderedJourneys(window.limit);
  const editionNumbers = new Set<number>();
  const disputed: CorrectionStatus[] = [];
  for (let origin = Math.max(0, window.earliest.day - lookBehind); origin <= window.latest.day; origin += 1) {
    const edition = book.forDay(window.issuer, origin);
    if (!edition) {
      continue;
    }
    editionNumbers.add(edition.key.number);
    // 争议行程不参与排序或领取，但仍在结果里说明其原册身份
    for (const status of book.disputes(edition.key)) {
      if (!disputed.some(item => item.editionFingerprint === status.editionFingerprint
          && item.service === status.service)) {
        disputed.push(status);
      }
    }
    const candidates = window.label === undefined ? book.all(edition.key) : book.forLabel(edition.key, window.label);
    for (const indexed of candidates) {
      fromService(indexed, origin, window, ranked);
    }
  }
  return {
    entries: ranked.items,
    total: ranked.total,
    editionNumbers: [...editionNumbers].sort((a, b) => a - b),
    disputed,
  };
}

export interface JourneySelection {
  readonly edition: EditionKey;
  readonly service: string;
  readonly origin: number;
  readonly boardAt: number;
  readonly leaveAt: number;
}

export function describeJourney(book: EditionBook, selection: JourneySelection): SelectedJourney {
  const origin = day(selection.origin);
  const indexed = book.forService(selection.edition, selection.service);
  if (!indexed || !running(indexed.frame.service, origin)) {
    fail('missing', '指定冻结版次在该日没有这趟行程');
  }
  const end = indexed.frame.service.marks.length - 1;
  const left = boundedInt(selection.boardAt, 0, end, '上车站位置');
  const right = boundedInt(selection.leaveAt, 0, end, '下车站位置');
  if (left >= right) {
    fail('invalid', '下车站应在上车站之后');
  }
  return result(indexed, origin, left, right);
}
