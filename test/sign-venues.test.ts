// Can the agent's own signer (wallet/key.ts signWithKey, what keysigner.ts calls with the keystore's
// secret) sign a real route build that spends a Lithos pool and one that spends a V3 position? Fully
// offline: the builds are the hosted endpoint's of 2026-12-17 (test/fixtures/route-venues-2026-12-17.json),
// their wallet inputs become boxes of a key made here for this run only (random, never printed, never
// saved, never funded), and the signing context is ten real block headers (test/fixtures). Nothing is
// sent anywhere.
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Transaction } from "ergo-lib-wasm-nodejs";
import { signWithKey } from "../src/wallet/key.ts";
import { boxIdOf, type TxBox } from "../src/shared/sign-check-model.ts";
import { fixturePath } from "./paths.ts";

interface SignableBuild {
  label: string;
  inputs: ((TxBox & { extension: Record<string, string> }) | { wallet: true; value: string; assets: { tokenId: string; amount: string | number }[] })[];
  dataInputs: TxBox[];
  outputs: TxBox[];
}
const BUILDS = (JSON.parse(readFileSync(fixturePath("route-venues-2026-12-17.json"), "utf8")) as { signable: { builds: SignableBuild[] } }).signable.builds;
/** Ten block headers of the chain, newest first, as ErgoScan gave them at height 1939488: the signing context. */
const HEADERS = (JSON.parse(readFileSync(fixturePath("ergoscan-headers-1939488.json"), "utf8")) as { items: { height: number }[] }).items;

/** A secp256k1 key for this run only, and its P2PK tree. The secret stays in this process. */
function throwawayKey(): { secret: Uint8Array; tree: string } {
  for (;;) {
    const secret = Uint8Array.from(randomBytes(32));
    try {
      const ecdh = createECDH("secp256k1");
      ecdh.setPrivateKey(secret);
      return { secret, tree: `0008cd${ecdh.getPublicKey("hex", "compressed")}` };
    } catch {
      secret.fill(0);
    }
  }
}

/** The build around `tree`: each wallet input a box of that key with the same value and tokens, outputs dated at the tip as a build made then. */
function rebuilt(build: SignableBuild, tree: string, tip: number) {
  const inputs = build.inputs.map((input, index) => {
    if (!("wallet" in input)) return input;
    const box: TxBox & { extension: Record<string, string> } = { transactionId: randomBytes(32).toString("hex"), index, value: input.value, ergoTree: tree, creationHeight: tip - 5, assets: input.assets.map((a) => ({ tokenId: a.tokenId, amount: String(a.amount) })), additionalRegisters: {}, extension: {} };
    box.boxId = boxIdOf(box) as string;
    return box;
  });
  const outputs = build.outputs.map((box) => ({ ...box, ergoTree: box.ergoTree === "WALLET" ? tree : box.ergoTree, creationHeight: tip }));
  const unsigned = { inputs: inputs.map((box) => ({ boxId: String(box.boxId), extension: box.extension })), dataInputs: build.dataInputs.map((box) => ({ boxId: String(box.boxId) })), outputs };
  return { unsigned, inputs, dataInputs: build.dataInputs };
}

test("signer: real route builds through Lithos pools (ErgoTree v3) and a V3 position sign offline, and every input's proof verifies", () => {
  assert.equal(HEADERS.length, 10);
  const tip = HEADERS[0].height;
  const key = throwawayKey();
  try {
    // ERG to LIT 0.5 ERG and LIT to RSN 1000 LIT: Lithos pools c0b21ac5 (ERG/token) and 54951819 (token/token),
    // ErgoTrees of version 3 (header 1b), context var 0 = swap. ergo-lib-wasm-nodejs 0.28.0 cannot read
    // them (NonConsumedBytes at input 0); 0.29.0-alpha-2f840d3 does.
    // ERG to BURN 1 ERG: position 8d0ac661 under the V3 shell, its validator in context var 1, the config box as data input.
    for (const [label, pool] of [["ERG to LIT 0.5 ERG", "c0b21ac5"], ["LIT to RSN 1000 LIT", "54951819"], ["ERG to BURN 1 ERG", "8d0ac661"]] as const) {
      const build = rebuilt(BUILDS.find((b) => b.label === label) as SignableBuild, key.tree, tip);
      assert.equal(build.inputs[0].assets?.[0]?.tokenId.slice(0, 8), pool, label);
      if (label !== "ERG to BURN 1 ERG") assert.equal(build.inputs[0].ergoTree.slice(0, 2), "1b", label);
      // signWithKey verifies every input's proof against the same boxes and context before it returns.
      const signed = signWithKey(key.secret, { ...build, headers: HEADERS });
      assert.match(signed.txId, /^[0-9a-f]{64}$/, label);
      const tx = Transaction.from_json(signed.text);
      assert.equal(tx.inputs().len(), build.inputs.length, label);
      assert.equal(tx.inputs().get(0).box_id().to_str(), build.inputs[0].boxId, label);
      assert.equal(tx.data_inputs().len(), build.dataInputs.length, label);
    }
  } finally {
    key.secret.fill(0);
  }
});
