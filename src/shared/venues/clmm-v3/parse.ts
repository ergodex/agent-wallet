/**
 * A Concentrated (V3) position read from its box, under a shell tree the caller names.
 * Source: packages/venues/src/clmm-v3/parse.ts of the ErgoDEX application.
 */
import type { NodeBox } from "../amm-v2/decode.ts";
import { hexToBytes, readVlq } from "../sigma.ts";
import { ERG_ID } from "../types.ts";
import { CL_BPS_DENOM, CL_FEE_DENOM, CL_FLOOR, type ClShell, type ClmmPosition } from "./types.ts";

function zigzagDecode(n: bigint): bigint {
  return (n >> 1n) ^ -(n & 1n);
}

/** Serialized Coll[Long] register value. */
export function collLongs(hex: string): bigint[] | null {
  const buf = hexToBytes(hex);
  if (buf[0] !== 0x11) return null;
  let at = 1;
  let count: bigint;
  [count, at] = readVlq(buf, at);
  const out: bigint[] = [];
  for (let i = 0; i < Number(count); i++) {
    let z: bigint;
    [z, at] = readVlq(buf, at);
    out.push(zigzagDecode(z));
  }
  return out;
}

/**
 * Parse and validate a CL position box, mirroring crux-boxes `cl/parse.rs`
 * (`try_from_box_any_generation` when `shells` lists a retired shell).
 * The box's ergoTree must equal one of `shells` exactly; a bps shell's fee is
 * normalised to ppm (x100) and its positions are withdraw-only.
 *
 * Net reserves match cl-validator.es exactly:
 *   ERG/token:   x = value - FLOOR - feeX,  y = tokens(1) - 1 - feeY
 *   token/token: x = tokens(1) - 1 - feeX,  y = tokens(2) - 1 - feeY
 */
export function parseClPosition(box: NodeBox, shells: readonly ClShell[]): ClmmPosition | null {
  const shell = shells.find((candidate) => candidate.tree === box.ergoTree);
  if (!shell) return null;

  const assets = box.assets ?? [];
  if (assets.length !== 2 && assets.length !== 3) return null;
  if (BigInt(assets[0].amount) !== 1n) return null;

  const regs = box.additionalRegisters ?? {};
  const r4 = collLongs(regs.R4 ?? "");
  if (!r4 || r4.length !== 3) return null;
  const r5 = collLongs(regs.R5 ?? "");
  if (!r5 || r5.length !== 2) return null;

  const [vx, vy, rawFee] = r4;
  const [feeX, feeY] = r5;
  if (vx < 0n || vy < 0n || feeX < 0n || feeY < 0n) return null;
  if (rawFee < 0n || rawFee >= (shell.feeUnit === "bps" ? CL_BPS_DENOM : CL_FEE_DENOM)) return null;
  const feePpm = shell.feeUnit === "bps" ? rawFee * 100n : rawFee;
  if (vx === 0n && vy === 0n) return null;

  const tokenToken = assets.length === 3;
  const x = tokenToken
    ? BigInt(assets[1].amount) - 1n - feeX
    : BigInt(box.value) - CL_FLOOR - feeX;
  const y = tokenToken
    ? BigInt(assets[2].amount) - 1n - feeY
    : BigInt(assets[1].amount) - 1n - feeY;
  if (x < 0n || y < 0n) return null;

  return {
    venueId: "clmm-v3",
    positionId: assets[0].tokenId,
    boxId: box.boxId,
    height: box.inclusionHeight ?? box.creationHeight,
    kind: tokenToken ? "token-token" : "erg-token",
    xId: tokenToken ? assets[1].tokenId : ERG_ID,
    yId: tokenToken ? assets[2].tokenId : assets[1].tokenId,
    x,
    y,
    vx,
    vy,
    feePpm,
    feeX,
    feeY,
    shellTree: shell.tree,
    withdrawOnly: shell.retired,
  };
}
