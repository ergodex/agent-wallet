/**
 * LithosDex V2 mainnet identities the wallet reads and the order defaults of LithosDex's reference
 * client (LithosDex's deployment and integration docs, client 1.1.0). The hub's NFT is the pools
 * module's constant in the source (lithos-v2/constants.ts).
 * Source: packages/venues/src/lithos-v2-orders/constants.ts of the ErgoDEX application.
 */

/** The canonical V2 ERG/LIT hub (a full-range pool), pinned by its NFT. */
export const LD2_HUB_POOL_NFT = "f4ecf0a08e12605a42251ed47ee377c052a620cce544a14939d86ce3d0c63479";

/** The V1 ERG/LIT hub, listed as venue kind 4 while the singleton's R6(4) names its tree. */
export const LD2_V1_HUB_POOL_NFT = "c0b21ac51481a5d242809d9b1e189a8baf3803fe347ca01833c1aeb380e6eb29";

/** BLAKE2b-256 of the whole trees (LithosDex's docs call them hashedPropBytes; checked in test/package.test.ts). */
export const LD2_ORDER_TREE_HASH = "8e88671913a4d625c2c3f215e6f54fb1481219792edf046637ef499280a3510b";
export const LD2_STREAM_TREE_HASH = "78c26837da3dbc4c4f9441d86e840ffff2c97b9c635942abbae26fd275a36b1e";
export const LD2_CHAIN_TREE_HASH = "2cb061e51301b337d52a585fca2775408d4ac226ad7bbddda7758216d53bc17a";
export const LD2_ROLLUP_FEE_TREE_HASH = "98237308ac7048b937357e2a3fcb8d708d9e45fd92c9debbc9f8066eab5d7fb8";
export const LD2_FULL_RANGE_GUARD_HASH = "2732bfb9e80f9b9ba1f7934388762c100ee7cfda868aa26e7e6b4b49ccf15a40";

/** CTX(0) of an order input: the path its script takes. */
export const LD2_MODE = { settle: 0, cancel: 1, expire: 2, publicFallback: 3 } as const;

/** Exit fee a chain box past hop 0 pays the rollup on cancel or expiry (CONST_EXIT_FEE). */
export const LD2_CHAIN_EXIT_FEE = 22_000_000n;

/** LithosDex's reference-client defaults (its LD2Execution and orders doc). */
export const LD2_DEFAULTS = {
  maxDropBps: 200,
  publicExecFeeErg: 3_000_000n,
  swapExpiryBlocks: 720,
  limitExpiryBlocks: 21_600,
  /** The UI's longest limit order: 365 days. */
  maxLimitExpiryBlocks: 262_800,
  streamChunks: 24,
  maxStreamChunks: 720,
  minInterval: 1,
  limitFills: 10,
  maxLimitFills: 100,
} as const;

/**
 * The ErgoDEX N2T pools LithosDex's block producers list by default (venue kind 2), as LithosDex's
 * settlement configuration (legacyVenues) ships them: [pool NFT, its token]. The tokens were read from
 * the live pool boxes on 2026-12-17 (height 1940376); every tree hashes to the singleton's R6(2).
 * A pair with no V2 full-range pool may name its pool here (LithosDex's integration docs: "write the
 * listed configured ErgoDEX pool"); builds check the live box again.
 */
export const LD2_CONFIGURED_ERGODEX_POOLS: readonly (readonly [string, string])[] = [
  ["cadac6db847a715e3577d8f2fbb2edfb2280f20924abf51bf83704a9ddc511b2", "8b08cdd5449a9592a9e79711d7d79249d7a03c535d17efaee83e216e80a44c4b"],
  ["9916d75132593c8b07fe18bd8d583bda1652eed7565cf41a4738ddd90fc992ec", "03faf2cb329f2e90d6d23b58d91bbb6c046aa143261cc21f52fbe2824bfcbf04"],
  ["47a811c68e49f6bfa6629602037ee65f8d175ddbc7b64bdb65ad40599b812fd0", "7a51950e5f548549ec1aa63ffdc38279505b11e7e803d01bcf8347e0123c88b0"],
  ["d86f6508c6b665bf4ba0bd3b56f7090404665b0cef26e5202d91127ed538f47c", "581d7df25808881b2b8b9b4e03e2f637c46a94f74a69a5da36434125bacb4e08"],
  ["46463b61bae37a3f2f0963798d57279167d82e17f78ccd0ccedec7e49cbdbbd1", "089990451bb430f05a85f4ef3bcb6ebf852b3d6ee68d86d78658b9ccef20074f"],
  ["666be5df835a48b99c40a395a8aa3ea6ce39ede2cd77c02921d629b9baad8200", "1fd6e032e8476c4aa54c18c1a308dce83940e8f4a28f576440513ed7326ad489"],
  ["576e9ccb7ee27341b097767a0cf3439c36747cf3226de9a88f314e878f893714", "59ee24951ce668f0ed32bdb2e2e5731b6c36128748a3b23c28407c5f8ccbf0f6"],
  ["1d5afc59838920bb5ef2a8f9d63825a55b1d48e269d7cecee335d637c3ff5f3f", "003bd19d0187117f130b62e1bcab0939929ff5c7709f843c5c4dd158949285d0"],
  ["a62a1603bae6c0d293f7b954672de6fa8eae9793d433cb02ee49dce736da54ac", "007fd64d1ee54d78dd269c8930a38286caa28d3f29d27cadcb796418ab15c283"],
  ["f40afb6f877c40a30c8637dd5362227285738174151ce66d6684bc1b727ab6cf", "9a06d9e545a41fd51eeffc5e20d818073bf820c635e2a9d922269913e0de369d"],
  ["9f3e7d43dd9b32f4e493053756e3e29af352614ac9871cb43ac7e548a03b7da0", "91289d5cefb9d78e3ea248d4e9c5b0e3c3de54f64bfae85c0070580961995262"],
  ["ae97c5eccd59a065cd973a8d6afb8bb79f9cc70368a7dcdf73aaeab1cedf6f6b", "e023c5f382b6e96fbd878f6811aac73345489032157ad5affb84aefd4956c297"],
  ["7f1759300b19287adbbcd03c877eae6c6de60f4c2962b1fc5ae2c6e2a684220c", "01dce8a5632d19799950ff90bca3b5d0ca3ebfa8aaafd06f0cc6dd1e97150e7f"],
  ["b98a03dcfc2094fe83fecafc9b1a4a6064c177f5e63ffadbb9621c32f7dd78a0", "a399dcd79a68eea82df4e9b30a11c61a96a671e767924c0cef2148fec9270df6"],
  ["4e3ca1a35b3eb40927b221c9c2b8fa8f66a5e4b9577acab334a9168db4ed2681", "85763f3893ddd8f7f820473ed0dcc3c40aa8398ec6075a8990f250b9d270e9b3"],
];
