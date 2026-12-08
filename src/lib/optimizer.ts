import type { IsoDate } from "./dateUtils";
import { addDays, isoFromYMD, totalDaysInYear, yearOf } from "./dateUtils";
import type { Constraints, PlanState } from "./state";
import { isWeekend } from "./state";

interface LeaveOpportunity {
  startDate: IsoDate;
  leaveDates: IsoDate[];
  requiredLeaves: number;
  totalDaysOff: number;
  efficiency: number;
}

interface OptimizerCtx {
  year: number;
  weekendOverrides: Set<IsoDate>;
  nationalHolidays: Set<IsoDate>;
  customHolidays: Set<IsoDate>;
}

function isOffForOptimizer(d: IsoDate, ctx: OptimizerCtx): boolean {
  return (
    isWeekend(d, ctx.weekendOverrides) ||
    ctx.nationalHolidays.has(d) ||
    ctx.customHolidays.has(d)
  );
}

function evaluateOpportunity(
  startDate: IsoDate,
  leaveLength: number,
  ctx: OptimizerCtx,
): LeaveOpportunity | null {
  const leaveDates: IsoDate[] = [];
  let current = startDate;
  let added = 0;

  while (added < leaveLength) {
    if (isOffForOptimizer(current, ctx)) {
      current = addDays(current, 1);
      if (yearOf(current) !== ctx.year) return null;
      continue;
    }
    leaveDates.push(current);
    added++;
    current = addDays(current, 1);
    if (yearOf(current) !== ctx.year) break;
  }

  if (added < leaveLength) return null;

  let checkStart = startDate;
  let lookBack = addDays(startDate, -1);
  while (yearOf(lookBack) === ctx.year && isOffForOptimizer(lookBack, ctx)) {
    checkStart = lookBack;
    lookBack = addDays(lookBack, -1);
  }

  const totalOff = new Set<IsoDate>();
  let checkDate = checkStart;
  const leaveSet = new Set(leaveDates);
  while (yearOf(checkDate) === ctx.year) {
    if (isOffForOptimizer(checkDate, ctx) || leaveSet.has(checkDate)) {
      totalOff.add(checkDate);
      checkDate = addDays(checkDate, 1);
    } else {
      break;
    }
  }

  if (totalOff.size === 0) return null;

  return {
    startDate: checkStart,
    leaveDates,
    requiredLeaves: leaveLength,
    totalDaysOff: totalOff.size,
    efficiency: totalOff.size / leaveLength,
  };
}

function countConsecutivePaidLeaves(
  leaveDates: IsoDate[],
  ctx: OptimizerCtx,
): number {
  if (leaveDates.length === 0) return 0;

  const sorted = [...leaveDates].sort();
  const leaveSet = new Set(sorted);

  let maxRun = 0;
  let curRun = 0;
  let prev: IsoDate | null = null;

  for (const d of sorted) {
    if (prev === null) {
      curRun = 1;
    } else {
      let check = addDays(prev, 1);
      let broken = false;
      while (check < d) {
        if (ctx.nationalHolidays.has(check) || ctx.customHolidays.has(check)) {
          broken = true;
          break;
        }
        if (!isWeekend(check, ctx.weekendOverrides) && !leaveSet.has(check)) {
          broken = true;
          break;
        }
        check = addDays(check, 1);
      }
      if (broken) {
        maxRun = Math.max(maxRun, curRun);
        curRun = 1;
      } else {
        curRun++;
      }
    }
    prev = d;
  }

  return Math.max(maxRun, curRun);
}

// The year as numbered days (0 = 1 January), so the greedy loop below works on
// plain numbers instead of date strings.
interface YearIndex {
  dates: IsoDate[];
  index: Map<IsoDate, number>;
  offBase: boolean[]; // weekend or holiday
}

function buildYearIndex(ctx: OptimizerCtx): YearIndex {
  const total = totalDaysInYear(ctx.year);
  const dates: IsoDate[] = [];
  const index = new Map<IsoDate, number>();
  const offBase: boolean[] = [];
  let d = isoFromYMD(ctx.year, 1, 1);
  for (let i = 0; i < total; i++) {
    dates.push(d);
    index.set(d, i);
    offBase.push(isOffForOptimizer(d, ctx));
    d = addDays(d, 1);
  }
  return { dates, index, offBase };
}

// How evenly the leave is spread over the year: 0 with no leave, nearer 1 the
// smaller the stretches without any leave are. Squaring the stretches makes
// one long stretch cost more than two half as long, so each new pick goes
// into the longest stretch left unless it wins clearly on days off.
function spreadScore(sortedLeave: number[], total: number): number {
  if (sortedLeave.length === 0) return 0;
  let sumSq = sortedLeave[0] ** 2 + (total - 1 - sortedLeave[sortedLeave.length - 1]) ** 2;
  for (let i = 1; i < sortedLeave.length; i++) {
    const g = sortedLeave[i] - sortedLeave[i - 1] - 1;
    sumSq += g * g;
  }
  return 1 - sumSq / (total * total);
}

interface MergedBlock {
  // Days off gained by adding this opportunity on top of the leaves already
  // picked. A weekend that already belongs to a picked block is not counted
  // again, so a Monday next to a picked Friday gains 1 day, not 3.
  gain: number;
  blockLen: number;
  leaves: IsoDate[];
}

function mergeWithPlanned(oppIdx: number[], used: boolean[], yi: YearIndex): MergedBlock {
  const total = yi.offBase.length;
  const inOpp = new Set(oppIdx);
  const off = (i: number) => yi.offBase[i] || used[i] || inOpp.has(i);

  let start = oppIdx[0];
  while (start - 1 >= 0 && off(start - 1)) start--;
  let end = oppIdx[oppIdx.length - 1];
  while (end + 1 < total && off(end + 1)) end++;

  let creditedBefore = 0;
  let segLen = 0;
  let segHasLeave = false;
  const leaves: IsoDate[] = [];
  for (let i = start; i <= end; i++) {
    if (inOpp.has(i)) {
      leaves.push(yi.dates[i]);
      if (segHasLeave) creditedBefore += segLen;
      segLen = 0;
      segHasLeave = false;
      continue;
    }
    segLen++;
    if (used[i]) {
      leaves.push(yi.dates[i]);
      segHasLeave = true;
    }
  }
  if (segHasLeave) creditedBefore += segLen;
  const blockLen = end - start + 1;
  return { gain: blockLen - creditedBefore, blockLen, leaves };
}

// Score = days off gained per leave day + the spread bonus (0 to 1). The days
// off decide whenever they differ by a whole day; the spread breaks the many
// ties between equally good picks.
function pickBest(
  opportunities: LeaveOpportunity[],
  used: Set<IsoDate>,
  remaining: number,
  yi: YearIndex,
  constraints: Constraints,
  extraFilter: (opp: LeaveOpportunity, merged: MergedBlock) => boolean,
): LeaveOpportunity | null {
  const total = yi.offBase.length;
  const usedArr: boolean[] = new Array(total).fill(false);
  const usedIdx: number[] = [];
  for (const d of used) {
    const i = yi.index.get(d);
    if (i !== undefined) {
      usedArr[i] = true;
      usedIdx.push(i);
    }
  }
  usedIdx.sort((a, b) => a - b);

  let best: LeaveOpportunity | null = null;
  let bestScore = -Infinity;
  for (const opp of opportunities) {
    if (opp.requiredLeaves > remaining) continue;
    const oppIdx = opp.leaveDates.map(d => yi.index.get(d) as number);
    if (oppIdx.some(i => usedArr[i])) continue;
    const merged = mergeWithPlanned(oppIdx, usedArr, yi);
    const eff = merged.gain / opp.requiredLeaves;
    if (eff + 1 <= bestScore) continue; // cannot win even with a perfect spread
    if (constraints.maxDaysOff10 && merged.blockLen > 10) continue;
    if (constraints.maxDaysOff5 && merged.blockLen > 5) continue;
    if (constraints.maxDaysOff14 && merged.blockLen > 14) continue;
    if (!extraFilter(opp, merged)) continue;
    const s = eff + spreadScore([...usedIdx, ...oppIdx].sort((a, b) => a - b), total);
    if (s > bestScore) {
      bestScore = s;
      best = opp;
    }
  }
  return best;
}

export function optimizeLeaves(
  state: PlanState,
  paidLeavesAmount: number,
  startDate: IsoDate,
  constraints: Constraints,
): { plannedLeaves: Set<IsoDate>; warning?: string } {
  const ctx: OptimizerCtx = {
    year: state.year,
    weekendOverrides: state.weekendOverrides,
    nationalHolidays: state.nationalHolidays,
    customHolidays: state.customHolidays,
  };

  const planned = new Set<IsoDate>();
  const yi = buildYearIndex(ctx);
  if (paidLeavesAmount === 0) return { plannedLeaves: planned };

  const allDays: IsoDate[] = [];
  let cur = startDate;
  while (yearOf(cur) === state.year) {
    allDays.push(cur);
    cur = addDays(cur, 1);
  }

  const opportunities: LeaveOpportunity[] = [];

  for (let i = 0; i < allDays.length; i++) {
    const opportunityStart = allDays[i];
    if (isOffForOptimizer(opportunityStart, ctx)) continue;

    const maxLen = Math.min(paidLeavesAmount, 20);
    for (let leaveLen = 1; leaveLen <= maxLen; leaveLen++) {
      const opp = evaluateOpportunity(opportunityStart, leaveLen, ctx);
      if (!opp) continue;
      // Days off in a row counts every day of the break: leave, weekends, holidays.
      if (constraints.minDaysOff10 && opp.totalDaysOff < 10) continue;
      if (constraints.minDaysOff5 && opp.totalDaysOff < 5) continue;
      if (opp.requiredLeaves > paidLeavesAmount) continue;
      if (constraints.maxDaysOff10 && opp.totalDaysOff > 10) continue;
      if (constraints.maxDaysOff5 && opp.totalDaysOff > 5) continue;
      if (constraints.maxDaysOff14 && opp.totalDaysOff > 14) continue;
      if (constraints.maxPaid10 && opp.requiredLeaves > 10) continue;
      if (constraints.maxPaid5 && opp.requiredLeaves > 5) continue;
      opportunities.push(opp);
    }
  }

  let remaining = paidLeavesAmount;
  const used = new Set<IsoDate>();

  // Satisfy minPaid first (one block), but pick the SPREAD-BEST candidate
  // among those that satisfy the consecutive-paid-leaves requirement.
  if (constraints.minPaid10 || constraints.minPaid5) {
    const required = constraints.minPaid10 ? 10 : 5;
    const opp = pickBest(opportunities, used, remaining, yi, constraints, o =>
      countConsecutivePaidLeaves(o.leaveDates, ctx) >= required,
    );
    if (!opp) {
      return {
        plannedLeaves: new Set(),
        warning: `Cannot satisfy constraint: need ${required} paid leaves in a row`,
      };
    }
    for (const d of opp.leaveDates) {
      planned.add(d);
      used.add(d);
    }
    remaining -= opp.requiredLeaves;
  }

  // Greedy pick by score (efficiency + spread). Re-evaluates each pick against
  // the current used set, so each new block lands in the largest remaining gap
  // unless raw efficiency strongly outweighs it.
  while (remaining > 0) {
    const opp = pickBest(opportunities, used, remaining, yi, constraints, (_o, merged) => {
      const cons = countConsecutivePaidLeaves(merged.leaves, ctx);
      if (constraints.maxPaid10 && cons > 10) return false;
      if (constraints.maxPaid5 && cons > 5) return false;
      return true;
    });
    if (!opp) break;
    for (const d of opp.leaveDates) {
      planned.add(d);
      used.add(d);
    }
    remaining -= opp.requiredLeaves;
  }

  // Leftover fallback: when no min constraint is set and there are still leaves
  // unused, place them on the single-day bridges that score best.
  const minActive =
    constraints.minDaysOff10 ||
    constraints.minDaysOff5 ||
    constraints.minPaid10 ||
    constraints.minPaid5;
  if (remaining > 0 && !minActive) {
    while (remaining > 0) {
      const opp = pickBest(
        opportunities,
        used,
        remaining,
        yi,
        constraints,
        (o, merged) => {
          if (o.requiredLeaves !== 1) return false;
          const cons = countConsecutivePaidLeaves(merged.leaves, ctx);
          if (constraints.maxPaid10 && cons > 10) return false;
          if (constraints.maxPaid5 && cons > 5) return false;
          return true;
        },
      );
      if (!opp) break;
      planned.add(opp.leaveDates[0]);
      used.add(opp.leaveDates[0]);
      remaining--;
    }
  }

  return { plannedLeaves: planned };
}

export function isBridgeDay(
  date: IsoDate,
  s: Pick<PlanState, "nationalHolidays" | "customHolidays" | "plannedLeaves" | "weekendOverrides">,
): boolean {
  const offDay = (d: IsoDate) =>
    isWeekend(d, s.weekendOverrides) ||
    s.nationalHolidays.has(d) ||
    s.customHolidays.has(d) ||
    s.plannedLeaves.has(d);

  if (offDay(date)) return false;

  const prev = addDays(date, -1);
  const next = addDays(date, 1);
  if (!offDay(prev) || !offDay(next)) return false;

  const year = yearOf(date);
  let total = 1;

  let walkBack = prev;
  while (yearOf(walkBack) === year && offDay(walkBack)) {
    total++;
    walkBack = addDays(walkBack, -1);
  }

  let walkForward = next;
  while (yearOf(walkForward) === year && offDay(walkForward)) {
    total++;
    walkForward = addDays(walkForward, 1);
  }

  return total >= 4;
}
