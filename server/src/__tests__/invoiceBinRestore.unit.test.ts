import { describe, expect, it } from '@jest/globals';
import { planBinRestore } from '../utils/invoiceBinRestore';

describe('planBinRestore', () => {
  it('splits one batch across its original bins in draw order', () => {
    const plan = planBinRestore({
      movements: [{ batchId: 7, quantity: -6 }],
      ratio: 1,
      draws: [
        { batchId: 7, locationId: 11, quantity: 2 },
        { batchId: 7, locationId: 12, quantity: 4 },
      ],
    });

    expect(plan).toEqual([
      { movementIndex: 0, batchId: 7, quantity: 6, bins: [
        { locationId: 11, quantity: 2 },
        { locationId: 12, quantity: 4 },
      ] },
    ]);
  });

  it('continues later partial returns after quantities already restored to each bin', () => {
    const plan = planBinRestore({
      movements: [{ batchId: 7, quantity: -7 }],
      ratio: 0.5,
      draws: [
        { batchId: 7, locationId: 11, quantity: 2 },
        { batchId: 7, locationId: 12, quantity: 5 },
      ],
      previouslyRestored: [
        { batchId: 7, locationId: 11, quantity: 2 },
        { batchId: 7, locationId: 12, quantity: 1.5 },
      ],
    });

    expect(plan).toEqual([
      { movementIndex: 0, batchId: 7, quantity: 3.5, bins: [
        { locationId: 12, quantity: 3.5 },
      ] },
    ]);
  });

  it('continues the bin cursor across multiple movements from the same batch', () => {
    const plan = planBinRestore({
      movements: [
        { batchId: 7, quantity: -3 },
        { batchId: 7, quantity: -5 },
      ],
      ratio: 0.5,
      draws: [
        { batchId: 7, locationId: 11, quantity: 2 },
        { batchId: 7, locationId: 12, quantity: 6 },
      ],
    });

    expect(plan).toEqual([
      { movementIndex: 0, batchId: 7, quantity: 1.5, bins: [
        { locationId: 11, quantity: 1.5 },
      ] },
      { movementIndex: 1, batchId: 7, quantity: 2.5, bins: [
        { locationId: 11, quantity: 0.5 },
        { locationId: 12, quantity: 2 },
      ] },
    ]);
  });

  it('restores a reservation-backed sale to its named bin, not the default bin', () => {
    const plan = planBinRestore({
      movements: [{ batchId: 9, quantity: -3 }],
      ratio: 1,
      draws: [{ batchId: 9, locationId: 41, quantity: 3 }],
      defaultLocations: new Map([[9, 1]]),
    });

    expect(plan[0]?.bins).toEqual([{ locationId: 41, quantity: 3 }]);
  });

  it('uses the chosen fallback bin, then the default bin when no draw exists', () => {
    const chosenPlan = planBinRestore({
      movements: [{ batchId: 5, quantity: -2 }],
      ratio: 1,
      draws: [],
      fallbackLocationId: 30,
      defaultLocations: new Map([[5, 1]]),
    });
    const defaultPlan = planBinRestore({
      movements: [{ batchId: 6, quantity: -4 }],
      ratio: 1,
      draws: [],
      defaultLocations: new Map([[6, 2]]),
    });

    expect(chosenPlan[0]?.bins).toEqual([{ locationId: 30, quantity: 2 }]);
    expect(defaultPlan[0]?.bins).toEqual([{ locationId: 2, quantity: 4 }]);
  });
});
