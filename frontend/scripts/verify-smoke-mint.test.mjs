import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodeDeployData, encodeFunctionData, getContractAddress, parseAbi, toHex } from "viem";
import { address, lifecycleClient, manifest, roles } from "./base-sepolia-fixtures.mjs";
import { AMOUNT_RANK_IDENTITY, AMOUNT_RANK_PROFILE } from "./local-lifecycle-core.mjs";
import { MANIFEST_PATH, manifestProvenance } from "./verify-base-sepolia-lifecycle.mjs";
import { verifySmokeMint } from "./verify-smoke-mint.mjs";

const hash = (x) => toHex(x, { size: 32 });
const nft = getContractAddress({ from: roles.owner, nonce: 6n });
function fixture() {
  const session = { schemaVersion: 2, runId: "mint-test", chainId: 84532, sourceCommit: "b".repeat(40),
    manifest: MANIFEST_PATH, auctionId: "1", roles: { ...roles }, nft: { address: nft, tokenId: "1" },
    profile: AMOUNT_RANK_PROFILE, expectedFormula: AMOUNT_RANK_IDENTITY };
  const bundle = { session, ...manifestProvenance(Buffer.from(JSON.stringify({ ...manifest,
    generatedAt: "2026-12-30T00:00:00.000Z", source: "foundry-broadcast:DeployTestnet.s.sol" }))) };
  const client = lifecycleClient(AMOUNT_RANK_PROFILE);
  const { creationBytecode } = JSON.parse(readFileSync(new URL("../src/contracts/smokeNftArtifact.json", import.meta.url), "utf8"));
  client.getBytecode = async () => "0x" + creationBytecode.slice(-5482);
  const read = client.readContract;
  const owners = { 110: roles.seller, 112: roles.seller };
  client.readContract = async (args) => {
    if (args.functionName === "nextAuctionId") return 1n;
    if (args.functionName === "nextTokenId") return args.blockNumber === 109n ? 1n : 2n;
    if (args.functionName === "ownerOf") return owners[args.blockNumber];
    if (args.functionName === "getApproved") return address(0);
    if (args.functionName === "isApprovedForAll") return false;
    return read(args);
  };
  const abi = parseAbi(["constructor(string,string)", "function mint(address)"]);
  const txs = [109n, 110n].map((number, i) => ({
    hash: hash(i + 1), blockHash: hash(number), blockNumber: number, transactionIndex: 0,
    from: roles.owner, to: i ? nft : null, chainId: 84532, nonce: i + 6, value: 0n, type: "eip1559",
    input: i ? encodeFunctionData({ abi, functionName: "mint", args: [roles.seller] })
      : encodeDeployData({ abi, bytecode: creationBytecode, args: ["BidBack Base Sepolia Smoke NFT - No Value", "BB-SMOKE"] })
  }));
  const receipts = txs.map((tx, i) => ({
    ...tx, transactionHash: tx.hash, contractAddress: i ? null : nft, status: "success", gasUsed: 50000n,
    logs: i ? [{ address: nft, data: "0x", logIndex: 0, removed: false, blockHash: tx.blockHash,
      transactionHash: tx.hash, transactionIndex: 0, blockNumber: tx.blockNumber,
      topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", hash(0), hash(2), hash(1)] }] : []
  }));
  client.getTransaction = async ({ hash: h }) => txs.find((tx) => tx.hash === h);
  client.getTransactionReceipt = async ({ hash: h }) => receipts.find((receipt) => receipt.transactionHash === h);
  const block = client.getBlock;
  client.getBlock = async (args) => ({ ...await block(args), transactions:
    txs.filter((tx) => tx.blockNumber === args.blockNumber).map((tx) => tx.hash) });
  return { client, bundle, session, owners, txs, receipts, log: receipts[1].logs[0],
    run: (create = hash(1), mint = hash(2)) => verifySmokeMint(client, bundle, create, mint) };
}

test("direct CREATE and mint are reproducible before approval, including after a pending receipt", async () => {
  const f = fixture();
  const receipt = f.receipts.pop();
  await assert.rejects(f.run());
  f.receipts.push(receipt);
  const result = await f.run();
  assert.deepEqual(result, await f.run());
  assert.equal(result.sourceVerification, "pending-not-evidenced");
  assert.equal(result.creation.hash, hash(1));
  assert.equal(result.mint.hash, hash(2));
  assert.equal(result.manifestChecksum, f.bundle.provenance.checksum);
  assert.doesNotThrow(() => JSON.stringify(result));
  await assert.rejects(f.run(hash(1), hash(1)));
  await assert.rejects(f.run(hash(2), hash(1)));
});

for (const [label, change] of [
  ["wrong chain", (f) => { f.client.getChainId = async () => 1; }],
  ["wrong model", (f) => { f.client.identity.FORMULA_ID = "unknown"; }],
  ["historical session", (f) => { f.session.schemaVersion = 1; delete f.session.profile; delete f.session.expectedFormula; }],
  ["wrong auction", (f) => { f.session.auctionId = "2"; }],
  ["role collision", (f) => { f.session.roles.bidderA = nft; }],
  ["different contract", (f) => { f.receipts[0].contractAddress = roles.owner; }],
  ["different bytecode with identical constructor", (f) => { f.txs[0].input = "0x00" + f.txs[0].input.slice(4); }],
  ["unexpected runtime", (f) => { f.client.getBytecode = async () => "0x6000"; }],
  ["front-run mint", (f) => { const read = f.client.readContract;
    f.client.readContract = args => args.functionName === "nextTokenId" ? 3n : read(args); }],
  ["different constructor", (f) => { f.txs[0].input += "00"; }],
  ["wrong caller", (f) => { f.txs[1].from = roles.bidderB; }],
  ["unexpected authorization", (f) => { f.txs[1].authorizationList = [{}]; }],
  ["invalid order", (f) => { f.txs[1].nonce = 5; }],
  ["wrong block membership", (f) => { const get = f.client.getBlock;
    f.client.getBlock = async (args) => ({ ...await get(args), transactions: [hash(990)] }); }],
  ["extra value", (f) => { f.txs[1].value = 1n; }],
  ["different calldata", (f) => { f.txs[1].input += "00"; }],
  ["reverted mint", (f) => { f.receipts[1].status = "reverted"; }],
  ["wrong event sender", (f) => { f.log.topics[1] = hash(3); }],
  ["wrong event recipient", (f) => { f.log.topics[2] = hash(3); }],
  ["wrong token", (f) => { f.log.topics[3] = hash(2); }],
  ["removed event", (f) => { f.log.removed = true; }],
  ["duplicate event", (f) => { f.receipts[1].logs.push(f.log); }],
  ["wrong mint owner", (f) => { f.owners[110] = roles.owner; }],
  ["later transfer", (f) => { f.owners[112] = roles.owner; }],
  ["prior operator approval", (f) => { const read = f.client.readContract;
    f.client.readContract = (args) => args.functionName === "isApprovedForAll" ? true : read(args); }],
  ["already approved", (f) => { const read = f.client.readContract;
    f.client.readContract = (args) => args.functionName === "getApproved" && args.blockNumber === 112n ? manifest.contracts.nftVault : read(args); }],
  ["block changed at recheck", (f) => { const get = f.client.getBlock; let seen = false;
    f.client.getBlock = async (args) => { const block = await get(args);
      if (args.blockNumber === 109n) { if (seen) block.hash = hash(700); seen = true; } return block; }; }]
]) test(`rejects ${label}`, async () => { const f = fixture(); change(f); await assert.rejects(f.run()); });

test("invalid CLI input emits a bounded error without exposing arguments", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("./verify-smoke-mint.mjs", import.meta.url)),
    "--rpc-url", "https://example.invalid/SECRET", "--rpc-url", "SECRET"], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Stop before T1/);
  assert.doesNotMatch(result.stderr, /SECRET/);
});
