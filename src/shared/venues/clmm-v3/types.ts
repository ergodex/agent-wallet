/**
 * The state of a Concentrated (V3) position and of the V3 protocol-fee config box.
 * Source: packages/venues/src/clmm-v3/types.ts of the ErgoDEX application.
 */

/**
 * cl-validator.es FEE_DENOM since the ceiling round (crux-contracts f8fa894): R4[2] is the LP fee
 * in parts per million over this (3000 = 0.3%, 0 = no fee, 10^6 itself is rejected as untradeable).
 * Positions on the retired f5e47f92 shell hold basis points instead; the parser normalises them
 * (x100, see `ClShell.feeUnit`). Not the same scale as amm-v2's FEE_DENOM = 1000.
 */
export const CL_FEE_DENOM = 1_000_000n;

/** The old FEE_DENOM (basis points), for R4[2] of a position on a retired bps shell. */
export const CL_BPS_DENOM = 10_000n;

/**
 * A shell tree the parser accepts. Every generation shares the shell template (same template hash),
 * so the exact tree tells them apart. `retired` shells (the validator is off the config whitelist)
 * hold withdraw-only positions.
 */
export interface ClShell {
  tree: string;
  feeUnit: "ppm" | "bps";
  retired: boolean;
}

/** cl-validator.es FLOOR: nanoERG an ERG/token position must retain above its accrued feeX. */
export const CL_FLOOR = 1_000_000n;

export type ClmmDirection = "x-for-y" | "y-for-x";

/** The numeric state the validator curve sees. Every field is the register's Long, as bigint. */
export interface ClmmState {
  /** Net X reserve (floor/dust/accrued fees excluded). */
  x: bigint;
  /** Net Y reserve. */
  y: bigint;
  /** Virtual X offset (R4[0]), immutable. */
  vx: bigint;
  /** Virtual Y offset (R4[1]), immutable. */
  vy: bigint;
  /** LP fee in parts per million over CL_FEE_DENOM (R4[2], x100 for a bps shell). */
  feePpm: bigint;
  /** Accrued, uncollected X-side fee counter (R5[0]). */
  feeX: bigint;
  /** Accrued, uncollected Y-side fee counter (R5[1]). */
  feeY: bigint;
}

export interface ClmmPosition extends ClmmState {
  venueId: "clmm-v3";
  /** tokens(0): the position identity token (exactly 1 unit). */
  positionId: string;
  boxId: string;
  height: number;
  kind: "erg-token" | "token-token";
  /** ERG_ID when kind is "erg-token". */
  xId: string;
  yId: string;
  /** The exact shell tree the box sits under. */
  shellTree: string;
  /** On a retired shell: only withdraw is possible. */
  withdrawOnly: boolean;
}

/**
 * Parsed cl-config box. `phi`/`floorBps`/`ceilBps` are the CLAMPED rates the validator
 * uses (`min(raw, CAP)`); the raw register values stay for display/audit.
 */
export interface ClProtocolConfig {
  /** R4 receiver propositionBytes, hex. */
  receiverPropBytes: string;
  phiRaw: bigint;
  floorBpsRaw: bigint;
  /** null for a legacy four-entry R5 (no ceiling): quoting then uses CEIL_CAP. */
  ceilBpsRaw: bigint | null;
  phi: bigint;
  floorBps: bigint;
  ceilBps: bigint;
  /** R6 signer set, 33-byte group elements as hex. */
  signers: string[];
  threshold: number;
}
