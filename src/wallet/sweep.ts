/**
 * `ergodex-agent-wallet wallet sweep`: everything the agent's wallet holds goes back to the owner's address
 * that the policy fixed at creation, in one transaction. CLI only, at a terminal, with the owner's
 * password and a typed confirmation; no MCP tool can call it and no tool can name another address.
 *
 * The boxes come from ErgoScan, so a sweep works while ErgoDEX's API is down; the signing context
 * comes from ErgoDEX's API, else ErgoScan; the relay is ErgoDEX's, else ErgoScan's.
 */
import { addressTree, boxIdOf, ERG_ID } from "../shared/sign-check-model.ts";
import { MINER_FEE_TREE } from "../shared/sign-check-ops.ts";
import { assertSameTx } from "../signer.ts";
import type { Remote } from "../remote.ts";
import { checkHeaders, CheckRefusal } from "./checks.ts";
import type { ErgoScan, ScanBox } from "./ergoscan.ts";
import { eip12Box, signWithKey } from "./key.ts";
import { signingHeaders } from "./keysigner.ts";
import { WalletError, withSecret, type Keystore, type WalletPolicy } from "./store.ts";

export const SWEEP_FEE = 2_000_000n;
/** A box with up to 100 tokens stays far under the 4 KB box limit. */
const MAX_TOKENS = 100;

export interface SweepPlan {
  unsigned: { inputs: (ReturnType<typeof eip12Box> & { extension: Record<string, string> })[]; dataInputs: never[]; outputs: { value: string; ergoTree: string; creationHeight: number; assets: { tokenId: string; amount: string }[]; additionalRegisters: Record<string, string> }[] };
  boxes: number;
  nanoErg: bigint;
  tokens: number;
  to: string;
}

/** The sweep of `boxes` to `owner`: one output with all ERG less the fee and every token, one fee output. */
export function planSweep(boxes: readonly ScanBox[], owner: string, height: number): SweepPlan {
  const tree = addressTree(owner);
  if (!tree || !/^0008cd/.test(tree)) throw new WalletError("the sweep address is not a wallet address");
  if (boxes.length === 0) throw new WalletError("the wallet holds nothing to sweep");
  let total = 0n;
  const tokens = new Map<string, bigint>();
  for (const box of boxes) {
    if (boxIdOf(box) !== box.boxId) throw new WalletError(`box ${box.boxId.slice(0, 8)}... is not the box it names`);
    total += BigInt(box.value);
    for (const asset of box.assets) tokens.set(asset.tokenId, (tokens.get(asset.tokenId) ?? 0n) + BigInt(asset.amount));
  }
  if (tokens.size > MAX_TOKENS) throw new WalletError(`the wallet holds ${tokens.size} different tokens; a sweep carries at most ${MAX_TOKENS}`);
  if (total < SWEEP_FEE + 1_000_000n) throw new WalletError("the wallet holds too little ERG to pay the network fee of a sweep");
  return {
    unsigned: {
      inputs: boxes.map((box) => ({ ...eip12Box(box), extension: {} })),
      dataInputs: [],
      outputs: [
        { value: (total - SWEEP_FEE).toString(), ergoTree: tree, creationHeight: height, assets: [...tokens].map(([tokenId, amount]) => ({ tokenId, amount: amount.toString() })), additionalRegisters: {} },
        { value: SWEEP_FEE.toString(), ergoTree: MINER_FEE_TREE, creationHeight: height, assets: [], additionalRegisters: {} },
      ],
    },
    boxes: boxes.length,
    nanoErg: total,
    tokens: tokens.size,
    to: owner,
  };
}

/** The plan's outputs pay the owner and the fee only, and the owner gets every token and all ERG but the fee. */
export function assertSweepOutputs(plan: SweepPlan, owner: string): void {
  const tree = addressTree(owner);
  const [main, fee, ...rest] = plan.unsigned.outputs;
  if (rest.length > 0 || !main || !fee || main.ergoTree !== tree || fee.ergoTree !== MINER_FEE_TREE || BigInt(fee.value) !== SWEEP_FEE || fee.assets.length > 0) throw new WalletError("the sweep pays someone other than the owner");
  if (BigInt(main.value) + BigInt(fee.value) !== plan.nanoErg) throw new WalletError("the sweep does not carry all ERG");
  if (main.assets.length !== plan.tokens || main.assets.some((asset) => asset.tokenId === ERG_ID)) throw new WalletError("the sweep does not carry every token");
}

export interface SweepDeps {
  remote: Remote;
  scan: ErgoScan;
  now?: () => number;
  log?: (line: Record<string, unknown>) => void;
}

/** The plan, with the boxes ErgoScan lists and no pending spend of the wallet in the way. */
export async function prepareSweep(policy: WalletPolicy, deps: SweepDeps): Promise<{ plan: SweepPlan; headers: Record<string, unknown>[] }> {
  if (!policy.owner) throw new WalletError("this wallet was created without a sweep address (--owner); it cannot be swept by this command");
  const pending = await deps.scan.pendingSpends(policy.address);
  if (pending.size > 0) throw new WalletError("the wallet has pending transactions; sweep after they confirm");
  const boxes = await deps.scan.unspent(policy.address);
  const { headers } = await signingHeaders(deps.remote, deps.scan, deps.now ?? Date.now, deps.log);
  checkHeaders(headers, (deps.now ?? Date.now)());
  const plan = planSweep(boxes, policy.owner, Number(headers[0].height));
  assertSweepOutputs(plan, policy.owner);
  return { plan, headers };
}

/** Signs the plan with the keystore and relays it (ErgoDEX, else ErgoScan). Returns the transaction id and who relayed it. */
export async function executeSweep(store: Keystore, password: string, policy: WalletPolicy, prepared: { plan: SweepPlan; headers: Record<string, unknown>[] }, deps: SweepDeps): Promise<{ txId: string; via: "ergodex" | "ergoscan" }> {
  assertSweepOutputs(prepared.plan, policy.owner as string);
  const { unsigned } = prepared.plan;
  const signed = withSecret(store, password, (secret) => signWithKey(secret, { unsigned, inputs: unsigned.inputs, dataInputs: [], headers: prepared.headers }));
  assertSameTx(unsigned, signed.text);
  try {
    const sent = await deps.remote.call("submit_signed_tx", { tx: signed.text });
    return { txId: String(sent?.txId ?? signed.txId), via: "ergodex" };
  } catch (error) {
    deps.log?.({ type: "agent_sweep_relay_fallback", reason: error instanceof Error ? error.message.slice(0, 160) : "error" });
  }
  try {
    return { txId: await deps.scan.submit(signed.text), via: "ergoscan" };
  } catch (error) {
    throw new CheckRefusal(`the sweep was signed but neither ErgoDEX nor ErgoScan took it (${error instanceof Error ? error.message.slice(0, 160) : "error"}); transaction ${signed.txId}`);
  }
}
