/**
 * The two facts of a DCA plan the wallet's check needs: the shortest interval the executor fills at
 * all, and how many blocks a short plan lives past its last period. The endpoint that builds the plan
 * and the order's validator compute the same.
 */

/** The shortest interval the executor fills at all: about five minutes. */
export const DCA3_FLOOR_INTERVAL_BLOCKS = 3;
/** Plans with parts at least this far apart (an hour) end with their last period. */
export const DCA3_DEFAULT_MIN_INTERVAL_BLOCKS = 30;

export const DCA3 = {
  /**
   * A plan with parts under an hour apart lives this many blocks past its last period: its executor
   * needs a block or two per part, and without the room a last part that is a block late would miss
   * the expiry and come back unsold (the contract fills only while HEIGHT < expiry). Plans an hour
   * or more apart end with their last period.
   */
  shortPlanGraceBlocks: 10,
} as const;

/** Blocks a plan lives past its last period (DCA3.shortPlanGraceBlocks). */
export function graceBlocks(intervalBlocks: number): number {
  return intervalBlocks < DCA3_DEFAULT_MIN_INTERVAL_BLOCKS ? DCA3.shortPlanGraceBlocks : 0;
}
