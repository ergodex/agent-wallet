import { blake2b } from "../../hash.ts";
import { bytesToHex, hexToBytes } from "../sigma.ts";
import { CP_N2T_TEST_TREE, CP_T2T_TEST_TREE } from "./trees.generated.ts";

/**
 * Crux constant-product (CP) pool scripts per network, derived exactly as crux-boxes
 * `cp/deployment.rs` derives them: the TEST build of `cp-pool-{n2t,t2t}.es` carries the config
 * NFT placeholder (32 bytes of 0x99) once; a network's tree is that build with its config NFT id in
 * place. The trees have header 0x00 (no constant segregation), so the script hash the config
 * box's R8 whitelists is blake2b256 of the whole tree, and the node's template hash is
 * blake2b256 of the tree without its header byte.
 *
 * A pool box is recognised only by exact equality of its ergoTree with a derived tree. The
 * networks are crux-boxes `cl-deployments.toml` entries (the CP pools share the CL config box);
 * test/shared.test.ts pins the derived script hashes against the ones the pool check carries.
 */

export type CpKind = "n2t" | "t2t";

export const CP_PLACEHOLDER_NFT = "99".repeat(32);

/** Config NFT per network: crux-boxes `cl-deployments.toml`. Mainnet has none yet. */
export const CP_NETWORKS: Readonly<Record<string, string>> = {
  "mainnet-staging": "289c9c0e8a394769cf5b9622546e58b263d20dd2504eabdcaa01515bf149da8b",
};

/** cp-pool-*.es `FeeDenom`: R4 (`feeNum`) is the share of the input that stays, over this. */
export const CP_FEE_DENOM = 10_000;

export interface CpTree {
  kind: CpKind;
  tree: string;
  /** blake2b256(tree): the entry R8 of the config box must hold for the pool to trade. */
  scriptHash: string;
  /** blake2b256(tree without the header byte): the node's byTemplateHash key. */
  templateHash: string;
}

export interface CpDeployment {
  network: string;
  configNftId: string;
  n2t: CpTree;
  t2t: CpTree;
}

function derive(kind: CpKind, template: string, configNftId: string): CpTree {
  if (!/^[0-9a-f]{64}$/.test(configNftId)) throw new Error("cp config nft");
  const at = template.indexOf(CP_PLACEHOLDER_NFT);
  if (at < 0 || template.indexOf(CP_PLACEHOLDER_NFT, at + 1) >= 0) throw new Error(`cp ${kind} template placeholder`);
  const tree = template.replace(CP_PLACEHOLDER_NFT, configNftId);
  const bytes = hexToBytes(tree);
  return {
    kind,
    tree,
    scriptHash: bytesToHex(blake2b(bytes)),
    templateHash: bytesToHex(blake2b(bytes.slice(1))),
  };
}

/** Both pool scripts of a config NFT. */
export function cpDeploymentOf(network: string, configNftId: string): CpDeployment {
  return {
    network,
    configNftId,
    n2t: derive("n2t", CP_N2T_TEST_TREE, configNftId),
    t2t: derive("t2t", CP_T2T_TEST_TREE, configNftId),
  };
}

const DEPLOYMENTS: readonly CpDeployment[] = Object.entries(CP_NETWORKS).map(([network, nft]) => cpDeploymentOf(network, nft));

/** The deployment of a network named in crux-boxes `cl-deployments.toml`, null for any other. */
export function cpDeployment(network: string): CpDeployment | null {
  return DEPLOYMENTS.find((deployment) => deployment.network === network) ?? null;
}

/** Which CP pool script `ergoTree` is, over every known network; null for anything else. */
export function cpTreeOf(ergoTree: string): { deployment: CpDeployment; tree: CpTree } | null {
  for (const deployment of DEPLOYMENTS) {
    if (ergoTree === deployment.n2t.tree) return { deployment, tree: deployment.n2t };
    if (ergoTree === deployment.t2t.tree) return { deployment, tree: deployment.t2t };
  }
  return null;
}

