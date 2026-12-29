import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LEGACY_PROFILE, AMOUNT_RANK_PROFILE, AMOUNT_RANK_IDENTITY } from "./local-lifecycle-core.mjs";
import { address, roles, manifest, context, snapshot, lifecycleClient } from "./base-sepolia-fixtures.mjs";
import {
  LifecycleVerificationError,
  PHASES,
  REPO_ROOT,
  assertBaseSepoliaChainId,
  assertExternalPreflightOutput,
  assertLifecyclePhase,
  calculateCanonicalEconomics,
  parseArgs,
  validateDistinctRoleAddresses,
  verifyFreshDeployment,
  verifyPhase,
  writeSnapshot
} from "./verify-base-sepolia-lifecycle.mjs";

test("refuses every chain other than Base Sepolia 84532", () => {
  assert.doesNotThrow(() => assertBaseSepoliaChainId(84532));
  for (const chainId of [1, 31337, 8453]) assert.throws(() => assertBaseSepoliaChainId(chainId), LifecycleVerificationError);
});

test("calculates the canonical economics with Solidity-compatible bigint division", () => {
  assert.deepEqual(calculateCanonicalEconomics(), {
    startPrice: 10000000000000000n, bidderAInitialCap: 12000000000000000n, bidderBCap: 15000000000000000n,
    bidderAFinalCap: 30000000000000000n, stepUpValue: 18000000000000000n, grossPremium: 20000000000000000n,
    protocolFee: 1000000000000000n, netPremium: 19000000000000000n, candidateDistribution: 9500000000000000n,
    rewardBidderB: 3800000000000000n, sellerProceeds: 25200000000000000n, refundBidderB: 15000000000000000n,
    totalDeposits: 45000000000000000n
  });
});

test("requires five valid distinct public role addresses", () => {
  assert.doesNotThrow(() => validateDistinctRoleAddresses(roles));
  assert.throws(() => validateDistinctRoleAddresses({ ...roles, bidderB: roles.bidderA }), /five distinct role addresses/);
});

test("before-P1 CLI is amount-rank only, outside sessions and persisted phases", () => {
  const args = { preflight: "before-p1", profile: AMOUNT_RANK_PROFILE, "rpc-url": "https://example.invalid",
    "source-commit": "a".repeat(40), owner: roles.owner, seller: roles.seller, "fee-recipient": roles.feeRecipient,
    "bidder-a": roles.bidderA, "bidder-b": roles.bidderB, output: "preflight.json" };
  const parse = (overrides) => parseArgs(Object.entries({ ...args, ...overrides }).flatMap(([key, value]) => [`--${key}`, value]));
  assert.deepEqual(parse({}), args);
  for (const invalid of [{ profile: LEGACY_PROFILE }, { session: "s" }, { phase: "before-create" },
    { "auction-id": "1" }, { manifest: "other" }, { "source-commit": "abc" }, { output: "" }]) {
    assert.throws(() => parse(invalid));
  }
});

test("preflight output belongs outside the source checkout", async () => {
  await assert.rejects(assertExternalPreflightOutput(path.join(REPO_ROOT, "frontend", "private.json")), /outside/);
  await assert.rejects(assertExternalPreflightOutput(path.join(REPO_ROOT, "private.json")), /outside/);
  await assertExternalPreflightOutput(path.join(REPO_ROOT, "..", "private.json"));
});

function freshClient() {
  const client = lifecycleClient(AMOUNT_RANK_PROFILE);
  const read = client.readContract;
  client.readContract = async (args) => {
    assert.ok(!["ownerOf", "getApproved", "getAuction"].includes(args.functionName));
    const result = await read(args);
    return args.functionName === "nextAuctionId" ? 1n : result;
  };
  return client;
}

test("fresh deployment uses one pinned block without producing NFT or lifecycle evidence", async () => {
  const client = freshClient();
  const result = await verifyFreshDeployment(client, manifest, roles);
  assert.equal(result.preflight, "before-p1");
  assert.equal(result.sourceVerification, "pending-not-evidenced");
  assert.equal(result.nextAuctionId, "1");
  assert.equal(result.escrowBalanceWei, "0");
  assert.deepEqual(result.deployment.observedFormula, AMOUNT_RANK_IDENTITY);
  assert.equal(result.lifecycle, undefined);
  assert.ok(client.pinnedReads.length > 20 && client.pinnedReads.every((number) => number === 112n));
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("before-P1 rejects historical addresses and invalid role assignments before RPC", async () => {
  const reused = { ...manifest, contracts: { ...manifest.contracts, nftVault: "0x709a8fde1e824adaef2cbe30683e884dac88bc67" } };
  await assert.rejects(verifyFreshDeployment({}, reused, roles), /Historical core/);
  for (const bidderB of [roles.seller, address(0), manifest.contracts.nftVault]) {
    await assert.rejects(verifyFreshDeployment({}, manifest, { ...roles, bidderB }), /distinct/);
  }
});

test("before-P1 fails on wrong network, model, prior activity, missing code and reorgs", async () => {
  await assert.rejects(verifyFreshDeployment(lifecycleClient(AMOUNT_RANK_PROFILE), manifest, roles), /nextAuctionId/);
  for (const [mutate, error] of [
    [(c) => { c.getChainId = async () => 1; }, /chain ID/],
    [(c) => { c.rawWidth = 608; }, /raw tuple bytes/],
    [(c) => { c.identity.FORMULA_ID = "unknown"; }, /formula identity/],
    [(c) => { c.getBalance = async () => 1n; }, /escrow balance/],
    [(c) => { c.getBytecode = async () => "0x"; }, /bytecode/],
    [(c) => { const block = c.getBlock; c.getBlock = (args) => block(args.blockTag ? {} : { blockNumber: 113n }); }, /Block changed/]
  ]) {
    const client = freshClient();
    mutate(client);
    await assert.rejects(verifyFreshDeployment(client, manifest, roles), error);
  }
});

for (const phase of ["before-create", "after-step-up", "after-finalize", "final"]) {
  test(`accepts a complete canonical ${phase} snapshot`, () => {
    assert.doesNotThrow(() => assertLifecyclePhase(snapshot(phase), context(phase)));
  });
}

test("reports step, expected and observed values", () => {
  const invalid = snapshot("after-step-up"); invalid.caps.bidderA = "1";
  assert.throws(() => assertLifecyclePhase(invalid, context("after-step-up")), (error) => error.message.includes("caps.bidderA") && error.message.includes("expected") && error.message.includes("observed 1"));
});

test("never silently accepts missing phase data", () => {
  const incomplete = snapshot("after-finalize"); delete incomplete.rewards;
  assert.throws(() => assertLifecyclePhase(incomplete, context("after-finalize")), /missing/);
});

test("all eleven phases use existing assertions and block-pinned reads", async () => {
  for (const [index, phase] of PHASES.entries()) {
    const client = lifecycleClient();
    const blockNumber = 101n + BigInt(index);
    const result = await verifyPhase(client, manifest, context(phase), blockNumber);
    assert.equal(result.block.number, blockNumber.toString());
    assert.ok(client.pinnedReads.length > 10);
    assert.ok(client.pinnedReads.every((number) => number === blockNumber));
    assertLifecyclePhase(result.lifecycle, context(phase));
  }
});

test("session CLI rejects overrides and requires persisted output; explicit invocation still parses", () => {
  assert.equal(parseArgs(["--rpc-url", "https://example.invalid", "--session", "session.json", "--phase", "final", "--output", "new.json"]).session, "session.json");
  assert.throws(() => parseArgs(["--rpc-url", "x", "--session", "s", "--phase", "final"]));
  assert.throws(() => parseArgs(["--rpc-url", "x", "--session", "s", "--phase", "final", "--output", "o", "--owner", roles.owner]));
  const args = { "rpc-url": "https://example.invalid", "auction-id": "7", owner: roles.owner, seller: roles.seller,
    "fee-recipient": roles.feeRecipient, "bidder-a": roles.bidderA, "bidder-b": roles.bidderB, nft: address(20), "token-id": "1", phase: "final", manifest: "manifest.json", profile: LEGACY_PROFILE };
  assert.deepEqual(parseArgs(Object.entries(args).flatMap(([key, value]) => [`--${key}`, value])), args);
});

test("snapshot persistence never overwrites an existing file", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "bidback-phase-"));
  try {
    const filename = path.join(directory, "phase.json");
    await writeSnapshot(filename, { public: true });
    await assert.rejects(writeSnapshot(filename, { replacement: true }), { code: "EEXIST" });
    assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), { public: true });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("reorg during phase verification is rejected", async () => {
  const client = lifecycleClient();
  let reads = 0;
  const getBlock = client.getBlock;
  client.getBlock = async (args) => ({ ...await getBlock(args), ...(reads++ ? { hash: `0x${"f".repeat(64)}` } : {}) });
  await assert.rejects(verifyPhase(client, manifest, context("final"), 112n), /Block changed/);
});

test("amount-rank economics assigns the whole pool without changing fees or refunds", () => {
  const old = calculateCanonicalEconomics(LEGACY_PROFILE);
  const current = calculateCanonicalEconomics(AMOUNT_RANK_PROFILE);
  assert.equal(current.rewardBidderB, 9500000000000000n);
  assert.equal(current.sellerProceeds, 19500000000000000n);
  for (const key of ["protocolFee", "refundBidderB", "totalDeposits", "candidateDistribution"]) assert.equal(current[key], old[key]);
  assert.throws(() => calculateCanonicalEconomics("unknown"));
});

test("all amount-rank phases verify 20 fields, five identities and both raw bidder scores at one block", async () => {
  for (const [index, phase] of PHASES.entries()) {
    const client = lifecycleClient(AMOUNT_RANK_PROFILE);
    const blockNumber = 101n + BigInt(index);
    const result = await verifyPhase(client, manifest, context(phase, AMOUNT_RANK_PROFILE), blockNumber);
    assert.deepEqual(result.deployment.observedFormula, AMOUNT_RANK_IDENTITY);
    assert.equal(result.deployment.params.rankSoftness, "4");
    assert.ok(client.pinnedReads.every((number) => number === blockNumber));
    if (index > 0) {
      assert.equal(result.lifecycle.auction.params.rankSoftness, "4");
      assert.deepEqual(result.lifecycle.scores, snapshot(phase, AMOUNT_RANK_PROFILE).scores);
    }
    if (index >= 5) {
      assert.equal(result.lifecycle.rewards.bidderA.entitlement, "0");
      assert.ok(BigInt(result.lifecycle.scores.bidderA) > 0n);
      assert.equal(result.lifecycle.rewards.bidderB.entitlement, "9500000000000000");
    }
  }
});

test("profile selection cannot be inferred from missing getters, width or RPC failures, including before-create", async () => {
  for (const profile of [LEGACY_PROFILE, AMOUNT_RANK_PROFILE]) {
    const client = lifecycleClient(profile);
    client.rawWidth = profile === LEGACY_PROFILE ? 640 : 608;
    await assert.rejects(verifyPhase(client, manifest, context("before-create", profile), 101n), /raw tuple bytes/);
  }
  for (const getter of ["FORMULA_ID", "ARITHMETIC_ID", "ROUNDING_ID", "SCORE_SCALE", "MAX_AMOUNT"]) {
    const client = lifecycleClient(AMOUNT_RANK_PROFILE);
    client.identity[getter] = typeof client.identity[getter] === "bigint" ? 1n : "unknown";
    await assert.rejects(verifyPhase(client, manifest, context("before-create", AMOUNT_RANK_PROFILE), 101n), /formula identity/);
    const missing = lifecycleClient(AMOUNT_RANK_PROFILE);
    const read = missing.readContract;
    missing.readContract = async (args) => { if (args.functionName === getter) throw new Error("unsupported or RPC timeout"); return read(args); };
    await assert.rejects(verifyPhase(missing, manifest, context("before-create", AMOUNT_RANK_PROFILE), 101n));
  }
  const failed = lifecycleClient(AMOUNT_RANK_PROFILE);
  failed.call = async () => { throw new Error("RPC timeout"); };
  await assert.rejects(verifyPhase(failed, manifest, context("final", AMOUNT_RANK_PROFILE), 112n));
  await assert.rejects(verifyPhase(lifecycleClient(), manifest, { ...context("final"), profile: undefined }, 112n), /profile/);
});

test("new verification rejects missing or wrong captured softness, changed winner history and reorgs", async () => {
  for (const mutate of [
    (args, result) => args.functionName === "getAuctionParams" ? { ...result, rankSoftness: undefined } : result,
    (args, result) => args.functionName === "getAuctionParams" ? { ...result, rankSoftness: "5" } : result,
    (args, result) => args.functionName === "params" ? { ...result, rankSoftness: "5" } : result,
    (args, result) => args.functionName === "bidderScores" && args.args[1] === roles.bidderA ? result + 1n : result
  ]) {
    const client = lifecycleClient(AMOUNT_RANK_PROFILE);
    const read = client.readContract;
    client.readContract = async (args) => mutate(args, await read(args));
    await assert.rejects(verifyPhase(client, manifest, context("after-finalize", AMOUNT_RANK_PROFILE), 106n));
  }
  const client = lifecycleClient(AMOUNT_RANK_PROFILE);
  const block = client.getBlock;
  let calls = 0;
  client.getBlock = async (args) => ({ ...await block(args), ...(calls++ ? { hash: `0x${"f".repeat(64)}` } : {}) });
  await assert.rejects(verifyPhase(client, manifest, context("final", AMOUNT_RANK_PROFILE), 112n), /Block changed/);
});

test("direct CLI requires profile and persisted session forbids profile overrides", () => {
  const direct = { "rpc-url": "https://example.invalid", "auction-id": "7", owner: roles.owner, seller: roles.seller,
    "fee-recipient": roles.feeRecipient, "bidder-a": roles.bidderA, "bidder-b": roles.bidderB, nft: address(20),
    "token-id": "1", phase: "final", manifest: "manifest.json" };
  const argv = Object.entries(direct).flatMap(([key, value]) => [`--${key}`, value]);
  assert.throws(() => parseArgs(argv), /profile/);
  assert.throws(() => parseArgs([...argv, "--profile", "unknown"]));
  assert.equal(parseArgs([...argv, "--profile", AMOUNT_RANK_PROFILE]).profile, AMOUNT_RANK_PROFILE);
  assert.throws(() => parseArgs(["--rpc-url", "x", "--session", "s", "--phase", "final", "--output", "o", "--profile", AMOUNT_RANK_PROFILE]));
});
