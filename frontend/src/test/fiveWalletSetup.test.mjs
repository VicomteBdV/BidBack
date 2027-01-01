// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeAbiParameters, encodeFunctionResult, formatTransaction, formatTransactionReceipt,
  toFunctionSelector, toHex, zeroAddress } from "viem";
import { amountRankParamsControllerAbi } from "../contracts/paramsControllerAbi";
import artifacts from "../contracts/testnetDeploymentArtifacts.json";
import smoke from "../contracts/smokeNftArtifact.json";
import { walletSequence } from "../lib/walletSequence.mjs";
import { confirmFiveWalletSetup } from "../lib/fiveWalletSetup";
import { parseJournal } from "../setup/deploymentSession";
import { verifyWalletJournal, importWalletSession } from "../../scripts/wallet-manifest.mjs";
import { roles, manifest as old, address, lifecycleClient, snapshot } from "../../scripts/base-sepolia-fixtures.mjs";
import { PHASES, phaseEvidence, verifyPhase, sessionContext, validateSession, manifestProvenance } from "../../scripts/verify-base-sepolia-lifecycle.mjs";
import { ACTORS, assembleEvidence, expectedTransactions, TRANSACTION_IDS } from "../../scripts/collect-base-sepolia-evidence.mjs";

const hash = n => toHex(n, { size: 32 });
const profile = "amount-rank-v1", sourceCommit = "a".repeat(40);
const config = { version: 2, chainId: 84532, sourceCommit, roles: { deployer: roles.owner, finalOwner: roles.owner,
  feeRecipient: roles.feeRecipient, seller: roles.seller, bidderA: roles.bidderA, bidderB: roles.bidderB } };
const steps = walletSequence(config, 7, artifacts, smoke);
const anchor = { number: "0xa", hash: hash(10) };
const contracts = Object.fromEntries(["paramsController", "nftVault", "escrowVault", "distributionVault", "reputationAdapter", "auctionHouse"]
  .map((key, i) => [key, steps[i].contractAddress]));
const nft = steps[15].contractAddress;
const runtimes = new Map([2746, 1828, 3174, 2226, 838, 12065].map((size, i) =>
  [steps[i].contractAddress, "0x" + artifacts.contracts[steps[i].intent.module].creationBytecode.slice(-2 * size)]));
runtimes.set(nft, "0x" + smoke.creationBytecode.slice(-5482));
const encode = (type, value) => encodeAbiParameters([{ type }], [value]);
const params = snapshot("after-create", profile).auction.params;
const state = new Map(Object.entries({ ...contracts, owner: roles.owner, feeRecipient: roles.feeRecipient }).map(([name, value]) =>
  [toFunctionSelector(name + "()"), encode("address", value)]));
state.set(toFunctionSelector("params()"), encodeFunctionResult({ abi: amountRankParamsControllerAbi, functionName: "params", result: params }));
state.set(toFunctionSelector("paused()"), hash(0));
state.set(toFunctionSelector("nextAuctionId()"), hash(1));

afterEach(() => vi.unstubAllEnvs());

function fixture(count = 17) {
  vi.stubEnv("BIDBACK_SETUP_SOURCE", sourceCommit);
  const txs = {}, receipts = {}, blocks = {}, client = lifecycleClient(profile);
  const ids = steps.slice(0, count).map((_, i) => hash(500 + i));
  const journal = parseJournal(JSON.stringify({ version: 2, profile: "amount-rank-v1:five-wallet-v2", config, startingNonce: 7,
    anchor, revision: count * 3, attempts: ids.map((hash, index) => ({ index, phase: "confirmed", hash })) }));
  for (const [i, id] of ids.entries()) {
    const { intent, contractAddress, logs } = steps[i];
    const fields = { transactionIndex: "0x0", blockNumber: toHex(11 + i), blockHash: hash(11 + i) };
    blocks[11 + i] = [id];
    txs[id] = { ...fields, type: "0x2", chainId: "0x14a34", nonce: toHex(intent.nonce), from: intent.account, to: intent.to,
      hash: id, value: "0x0", input: intent.data };
    receipts[id] = { ...fields, type: "0x2", transactionHash: id, status: "0x1", gasUsed: "0x10000", from: intent.account,
      to: intent.to, contractAddress, logs: logs.map((log, index) => ({ ...fields, ...structuredClone(log), address: contractAddress ?? intent.to,
        transactionHash: id, logIndex: toHex(index), removed: false })) };
  }
  const read = client.readContract;
  const remap = value => {
    if (Array.isArray(value)) return value.map(remap);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, remap(v)]));
    if (value === address(20)) return nft;
    const key = Object.keys(old.contracts).find(k => old.contracts[k] === value);
    return key ? contracts[key] : value;
  };
  client.readContract = async args => {
    const { functionName: fn, blockNumber: number } = args;
    if (fn === "nextAuctionId") return number < 102n ? 1n : 2n;
    if (fn === "nextTokenId") return number < 27n ? 1n : 2n;
    if (fn === "isApprovedForAll") return false;
    if (number < 101n && fn === "ownerOf") return roles.seller;
    if (number < 101n && fn === "getApproved") return zeroAddress;
    return remap(await read({ ...args, blockNumber: number < 101n ? 101n : number }));
  };
  const getBalance = client.getBalance;
  client.getBalance = args => args.blockNumber < 101n ? 0n : getBalance(args);
  client.getBlock = async ({ blockNumber: number = BigInt(client.tip) }) =>
    ({ number, hash: hash(number), timestamp: 1800000000n + number, transactions: blocks[number] ?? [] });
  client.tip = 40;
  client.getBytecode = async ({ address }) => runtimes.get(address);
  client.getTransaction = async ({ hash }) => formatTransaction(txs[hash]);
  client.getTransactionReceipt = async ({ hash }) => formatTransactionReceipt(receipts[hash]);
  client.request = async ({ method, params }) => {
    if (method === "eth_chainId") return "0x14a34";
    if (method === "eth_getTransactionByHash") return txs[params[0]];
    if (method === "eth_getTransactionReceipt") return receipts[params[0]];
    if (method === "eth_getCode") return runtimes.get(params[0]) ?? "0x";
    if (method === "eth_getTransactionCount") return params[1] === "0xa" || params[1].blockHash === anchor.hash ? "0x7" : toHex(7 + count);
    if (method === "eth_getBlockByNumber") {
      const n = params[0] === "latest" ? client.tip : Number(params[0]);
      return { number: toHex(n), hash: hash(n), transactions: blocks[n] ?? [] };
    }
    if (method === "eth_call") {
      const { to, data } = params[0], selector = data.slice(0, 10);
      if (selector === toFunctionSelector("auctionHouse()") && count <= 6 + [contracts.nftVault, contracts.escrowVault, contracts.distributionVault].indexOf(to)) return hash(0);
      if (selector === toFunctionSelector("nextTokenId()")) return hash(count === 17 ? 2 : 1);
      if (selector === toFunctionSelector("ownerOf(uint256)")) return hash(2);
      if (["getApproved(uint256)", "isApprovedForAll(address,address)"].some(sig => toFunctionSelector(sig) === selector)) return hash(0);
      for (const [k,v] of Object.entries(client.identity)) if (toFunctionSelector(k + "()") === selector) return encode("string", v);
      return state.get(selector);
    }
    throw Error("Unexpected RPC");
  };
  return { client, journal, ids, txs, receipts, blocks,
    browser: () => confirmFiveWalletSetup(client, config, 7, ids, anchor),
    verify: () => verifyWalletJournal(client, journal, config, count === 17 ? "fixture" : undefined) };
}

it("reconstructs every interruption boundary without sending or trusting the local step", async () => {
  for (let n = 0; n <= 17; n++) {
    const f = fixture(n);
    const result = await f.browser();
    expect(result, "prefix " + n).toMatchObject({ status: "verified", next: steps[n]?.intent ?? null });
    expect(result.observations).toHaveLength(n);
  }
}, 15000);

it.each([
  ["incorrect bytecode", f => { f.txs[f.ids[0]].input += "ff"; }],
  ["fee constructor", f => { f.txs[f.ids[5]].input = f.txs[f.ids[5]].input.slice(0, -1) + "0"; }],
  ["wrong link", f => { f.txs[f.ids[6]].to = contracts.escrowVault; }],
  ["wrong ownership log", f => { f.receipts[f.ids[12]].logs[0].topics[2] = hash(8); }],
  ["relayed admin", f => { f.txs[f.ids[8]].from = roles.bidderB; }],
  ["wrong nonce", f => { f.txs[f.ids[11]].nonce = "0x0"; }],
  ["missing receipt", f => { delete f.receipts[f.ids[3]]; }],
  ["wrong block membership", f => { f.blocks[18] = [hash(9)]; }],
  ["no second confirmation", f => { f.client.tip = 27; }],
  ["authorization", f => { f.txs[f.ids[15]].authorizationList = []; }],
  ["NFT creation target", f => { f.receipts[f.ids[15]].contractAddress = roles.owner; }],
  ["wrong NFT recipient", f => { f.receipts[f.ids[16]].logs[0].topics[2] = hash(3); }],
  ["token race", f => { f.receipts[f.ids[16]].logs[0].topics[3] = hash(2); }],
  ["removed log", f => { f.receipts[f.ids[16]].logs[0].removed = true; }],
  ["duplicate receipt", f => { f.receipts[f.ids[16]] = f.receipts[f.ids[1]]; }],
  ["unexpected funds", f => { f.txs[f.ids[4]].value = "0x1"; }]
])("blocks %s both in setup and independent import", async (_, mutate) => {
  const f = fixture();
  mutate(f);
  expect((await f.browser()).status).toBe("blocked");
  await expect(f.verify()).rejects.toThrow();
});

it("refuses stale source, changed roles, historical journals, pending or replayed attempts and noncanonical anchors", async () => {
  const f = fixture();
  vi.stubEnv("BIDBACK_SETUP_SOURCE", "c".repeat(40));
  expect((await f.browser()).status).toBe("blocked");
  for (const change of [j => j.version = 1, j => j.config.sourceCommit = "d".repeat(40), j => j.config.roles.seller = roles.owner,
    j => j.attempts[5].phase = "submitted", j => j.attempts[7].hash = j.attempts[0].hash, j => j.anchor.hash = hash(999)]) {
    const copy = structuredClone(f.journal);
    change(copy);
    await expect(verifyWalletJournal(f.client, copy, config, "fixture")).rejects.toThrow();
  }
});

it("retains the same core proof after a refused NFT creation but blocks unresolved and extra operations", async () => {
  const f = fixture(15);
  const original = await f.verify();
  const next = { index: 15, phase: "rejected", hash: null };
  const journal = { ...f.journal, revision: f.journal.revision + 2, attempts: [...f.journal.attempts, next] };
  expect((await verifyWalletJournal(f.client, journal, config)).manifest).toEqual(original.manifest);
  for (const phase of ["dispatching", "unknown", "submitted", "confirmed"]) {
    next.phase = phase;
    next.hash = ["submitted", "confirmed"].includes(phase) ? hash(515) : null;
    await expect(verifyWalletJournal(f.client, journal, config)).rejects.toThrow();
  }
});

it("links the 15-step private manifest to the separate mint and all 11 schema 2 phases after settlement", async () => {
  const core = await fixture(15).verify();
  const f = fixture();
  const prepared = await f.verify();
  expect(core.manifest).toEqual(prepared.manifest);
  expect(Object.values(core.manifest.contracts)).toHaveLength(6);
  expect(core.manifest.source).toMatch(/^wallet-extension-v2:/);
  expect(() => manifestProvenance(Buffer.from(JSON.stringify(core.manifest)))).toThrow();
  const { session, manifest, provenance } = prepared;
  for (const bad of ["../" + session.manifest, "wallet-unknown.json", "wallet-setup.json"])
    expect(() => validateSession({ ...session, manifest: bad })).toThrow();
  const dir = await mkdtemp(join(tmpdir(), "wallet-test-"));
  const file = join(dir, session.manifest);
  f.client.tip = 112;
  try {
    await writeFile(join(dir, "wallet-setup.json"), JSON.stringify(f.journal));
    await writeFile(file, JSON.stringify(manifest, null, 2) + "\n");
    const load = () => importWalletSession(f.client, session, join(dir, "session.json"));
    const bundle = await load();
    expect(bundle.provenance).toEqual(provenance);
    await writeFile(file, JSON.stringify(manifest));
    await expect(load()).rejects.toThrow();
    const actions = expectedTransactions(session, manifest);
    const transactions = { P1: f.ids[15] };
    for (const [i, id] of TRANSACTION_IDS.entries()) {
      if (!i) continue;
      const { to, value, input } = actions[id];
      const key = hash(600 + i);
      transactions[id] = key;
      f.blocks[100 + i] = [key];
      const meta = { from: roles[ACTORS[id]], to, blockHash: hash(100 + i), blockNumber: toHex(100 + i), transactionIndex: "0x0", type: "0x2" };
      f.txs[key] = { ...meta, hash: key, input, value: toHex(value), nonce: toHex(i), chainId: "0x14a34" };
      f.receipts[key] = { ...meta, contractAddress: null, transactionHash: key, status: "0x1", logs: [], gasUsed: "0x5000" };
    }
    const request = f.client.request;
    f.client.request = async args => {
      if (args.method !== "eth_call") return request(args);
      const id = ["T7","T8","T9","T10","T11"].find(id => actions[id].input === args.params[0].data);
      const signature = { T7: "NFTAlreadyClaimed()", T8: "RefundAlreadyClaimed()", T9: "RewardAlreadyClaimed()", T10: "NothingToClaim()", T11: "NothingToClaim()" }[id];
      throw { cause: { data: toFunctionSelector(signature) } };
    };
    const phases = await Promise.all(PHASES.map(async (phase, i) => phaseEvidence(session, provenance, phase,
      await verifyPhase(f.client, manifest, sessionContext(session, manifest, phase), 101n + BigInt(i)))));
    const { schemaVersion, runId, chainId, auctionId, expectedFormula } = session;
    const input = { schemaVersion, runId, sourceCommit, chainId, auctionId, profile, expectedFormula,
      manifestChecksum: provenance.checksum, transactions };
    const evidence = await assembleEvidence(f.client, bundle, input, phases);
    expect(evidence.coreDeploymentTransactions.transactions).toHaveLength(15);
    expect(evidence.smokeMint.mint.hash).toBe(f.ids[16]);
    expect(evidence.duplicateSimulations).toHaveLength(5);
    expect(evidence.readinessGateAdvanced).toBe(false);
    f.blocks[105] = [];
    await expect(assembleEvidence(f.client, bundle, input, phases)).rejects.toThrow();
    transactions.P1 = f.ids[16];
    await expect(assembleEvidence(f.client, bundle, input, phases)).rejects.toThrow();
  } finally { await rm(dir, { recursive: true }); }
}, 15000);
