import { roundQty } from './quantity';

export interface BinRestoreMovement {
  batchId: number | null;
  quantity: number;
}

export interface BinRestoreDraw {
  batchId: number;
  locationId: number;
  quantity: number;
}

export interface PreviouslyRestoredBin {
  batchId: number;
  locationId: number;
  quantity: number;
}

export interface BinRestorePlan {
  movementIndex: number;
  batchId: number;
  quantity: number;
  bins: Array<{ locationId: number; quantity: number }>;
}

export interface PlanBinRestoreInput {
  movements: BinRestoreMovement[];
  ratio: number;
  draws: BinRestoreDraw[];
  previouslyRestored?: PreviouslyRestoredBin[];
  fallbackLocationId?: number;
  defaultLocations?: ReadonlyMap<number, number>;
}

type PlanningState = {
  drawsByBatch: Map<number, BinRestoreDraw[]>;
  restoredByBin: Map<string, number>;
  cursors: Map<number, number>;
};

function binKey(batchId: number, locationId: number): string {
  return `${batchId}:${locationId}`;
}

function makePlanningState(input: PlanBinRestoreInput): PlanningState {
  const drawsByBatch = new Map<number, BinRestoreDraw[]>();
  for (const draw of input.draws) {
    const rows = drawsByBatch.get(draw.batchId) ?? [];
    rows.push(draw);
    drawsByBatch.set(draw.batchId, rows);
  }

  const restoredByBin = new Map<string, number>();
  for (const row of input.previouslyRestored ?? []) {
    restoredByBin.set(binKey(row.batchId, row.locationId), roundQty(Number(row.quantity)));
  }
  return { drawsByBatch, restoredByBin, cursors: new Map() };
}

function planMovement(
  movement: BinRestoreMovement,
  movementIndex: number,
  input: PlanBinRestoreInput,
  state: PlanningState,
): BinRestorePlan | undefined {
  if (movement.batchId === null) return undefined;
  const batchId = movement.batchId;
  const quantity = roundQty(Math.abs(movement.quantity) * input.ratio);
  const ledgerBins = state.drawsByBatch.get(batchId) ?? [];
  const bins = ledgerBins.length === 0
    ? planFallbackBin(batchId, quantity, input)
    : planLedgerBins(batchId, quantity, ledgerBins, state);
  return { movementIndex, batchId, quantity, bins };
}

function planFallbackBin(
  batchId: number,
  quantity: number,
  input: PlanBinRestoreInput,
): Array<{ locationId: number; quantity: number }> {
  const locationId = input.fallbackLocationId ?? input.defaultLocations?.get(batchId);
  return locationId === undefined ? [] : [{ locationId, quantity }];
}

function planLedgerBins(
  batchId: number,
  quantity: number,
  ledgerBins: BinRestoreDraw[],
  state: PlanningState,
): Array<{ locationId: number; quantity: number }> {
  let cursor = state.cursors.get(batchId) ?? 0;
  let left = quantity;
  const bins: Array<{ locationId: number; quantity: number }> = [];

  while (left > 0 && cursor < ledgerBins.length) {
    const draw = ledgerBins[cursor];
    const key = binKey(batchId, draw.locationId);
    const alreadyRestored = state.restoredByBin.get(key) ?? 0;
    const available = roundQty(Number(draw.quantity) - alreadyRestored);
    if (available <= 0) {
      cursor += 1;
      continue;
    }

    const take = roundQty(Math.min(left, available));
    bins.push({ locationId: draw.locationId, quantity: take });
    const restored = roundQty(alreadyRestored + take);
    state.restoredByBin.set(key, restored);
    left = roundQty(left - take);
    if (roundQty(Number(draw.quantity) - restored) <= 0) cursor += 1;
  }

  state.cursors.set(batchId, cursor);
  if (left > 0) addOverflowToLastBin(batchId, left, ledgerBins, state, bins);
  return bins;
}

function addOverflowToLastBin(
  batchId: number,
  quantity: number,
  ledgerBins: BinRestoreDraw[],
  state: PlanningState,
  bins: Array<{ locationId: number; quantity: number }>,
): void {
  const lastBin = ledgerBins[ledgerBins.length - 1];
  bins.push({ locationId: lastBin.locationId, quantity });
  const key = binKey(batchId, lastBin.locationId);
  state.restoredByBin.set(key, roundQty((state.restoredByBin.get(key) ?? 0) + quantity));
}

/**
 * Plan exact-bin stock restores without writing to the database.
 * Draws and movements retain their original order. Prior partial returns seed
 * the same per-bin cursor used by the database writer.
 */
export function planBinRestore(input: PlanBinRestoreInput): BinRestorePlan[] {
  const state = makePlanningState(input);
  const plans: BinRestorePlan[] = [];
  for (const [movementIndex, movement] of input.movements.entries()) {
    const plan = planMovement(movement, movementIndex, input, state);
    if (plan) plans.push(plan);
  }
  return plans;
}
