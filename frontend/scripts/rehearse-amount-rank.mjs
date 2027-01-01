#!/usr/bin/env node
// Disposable Anvil only. No RPC argument, wallet, signing material or public manifest.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPublicClient, encodeDeployData, encodeFunctionData, getAddress, http, keccak256,
  sha256, toFunctionSelector, toHex } from "viem";
import { AMOUNT_RANK_PROFILE as profile, assertExactRevertCall, assertExpectedLocalParams, assertLocalChainId,
  assertParameterTupleWidths, paramsFromTuple, readFormulaIdentity, allocateAmountRankRewards,
  calculateAmountRankScores } from "./local-lifecycle-core.mjs";
import { calculateCanonicalEconomics } from "./verify-base-sepolia-lifecycle.mjs";
import { ACTORS, expectedTransactions } from "./collect-base-sepolia-evidence.mjs";
import { smokeRuntime, walletSequence } from "../src/lib/walletSequence.mjs";
import { coreContractKeys } from "./deployment-json-validator.mjs";

const root = new URL("../../", import.meta.url);
const json = path => JSON.parse(readFileSync(new URL(path, root), "utf8"));
// Preserve DeployTestnet's constructor order. Solidity's NFTVault getter is nftVault.
const moduleKeys = { ParamsController: "paramsController", NFTVault: "nftVault", EscrowVault: "escrowVault",
  DistributionVault: "distributionVault", ReputationAdapter: "reputationAdapter", AuctionHouse: "auctionHouse" };
const modules = Object.keys(moduleKeys);
const nftArgs = ["BidBack Base Sepolia Smoke NFT - No Value", "BB-SMOKE"];
const U = 10n ** 15n;
const Q = 1n << 136n;
const roles = ["owner", "seller", "feeRecipient", "bidderA", "bidderB", "bidderC"];
const actors = Object.fromEntries(roles.map((name, i) => [name, getAddress(toHex(0x10001 + i, { size: 20 }))]));

// Hand-derived expectations in wei. Scores use each bidder's delta at the GLOBAL rank.
// In the second case B gets 15*4/5 + 7*4/7 = 16, C gets 18*4/6 = 12.
// B's 4/7 share has the larger remainder. The third case has one tied residual wei.
const scenarios = [
  { name: "canonical", bids: [["bidderA", 12n*U], ["bidderB", 15n*U], ["bidderA", 30n*U]],
    scores: [24n*U*Q, 12n*U*Q], rewards: [9500000000000000n], seller: 19500000000000000n, deposits: 45n*U },
  { name: "loser-rebid", bids: [["bidderA", 12n*U], ["bidderB", 15n*U], ["bidderC", 18n*U],
    ["bidderB", 22n*U], ["bidderA", 30n*U]], scores: [21n*U*Q, 16n*U*Q, 12n*U*Q],
    rewards: [5428571428571429n, 4071428571428571n], seller: 19500000000000000n, deposits: 70n*U },
  { name: "tied-remainder", bids: [["bidderA", 12n*U], ["bidderB", 15n*U], ["bidderC", 18n*U], ["bidderA", 30n*U+2n]],
    scores: [12n*U*Q + (18n*U+2n)*Q*4n/7n, 12n*U*Q, 12n*U*Q],
    rewards: [4750000000000001n, 4750000000000000n], seller: 19500000000000001n, deposits: 63n*U+2n }
];

function checkLedgers() {
  assert.deepEqual(Object.values(moduleKeys).sort(), [...coreContractKeys].sort());
  const legacy = calculateCanonicalEconomics("legacy-capped-v1");
  const current = calculateCanonicalEconomics(profile);
  assert.deepEqual([legacy.rewardBidderB, legacy.sellerProceeds], [3800000000000000n, 25200000000000000n]);
  assert.deepEqual([current.rewardBidderB, current.sellerProceeds], [9500000000000000n, 19500000000000000n]);
  for (const result of [current, legacy]) {
    assert.deepEqual([result.totalDeposits, result.refundBidderB, result.protocolFee], [45n*U, 15n*U, U]);
  }
  for (const scenario of scenarios) {
    const caps = new Map(scenario.bids);
    const participants = [...caps.keys()];
    const bids = scenario.bids.map(([actor, newCapWei]) => ({ bidderIndex: participants.indexOf(actor), newCapWei }));
    const { scores } = calculateAmountRankScores({ bids, bidderCount: caps.size, h: 4n });
    const price = caps.get("bidderA");
    const fee = (price - 10n*U) / 20n;
    const pool = (price - 10n*U - fee) / 2n;
    assert.deepEqual(scores, scenario.scores);
    assert.deepEqual(allocateAmountRankRewards({ pool, scores, winnerIndex: 0 }).rewards, [0n, ...scenario.rewards]);
    const sum = values => values.reduce((x, y) => x + y, 0n);
    assert.equal(sum([...caps.values()]), scenario.deposits);
    assert.equal(sum(scenario.rewards), pool);
    assert.equal(sum([...caps.values()].slice(1)) + scenario.seller + fee + pool, scenario.deposits);
  }
  return { scope: "offline-ledgers-only", scenarios, legacy, current };
}

function artifacts() {
  const bundle = json("frontend/src/contracts/testnetDeploymentArtifacts.json");
  const contracts = {};
  for (const name of [...modules, "LocalERC721"]) {
    const { abi, bytecode, deployedBytecode } = json(`out/${name}.sol/${name}.json`);
    for (const code of [bytecode.object, deployedBytecode.object]) assert.match(code, /^0x([0-9a-f]{2})+$/i);
    if (name !== "LocalERC721") {
      const expected = bundle.contracts[name];
      assert.ok(bytecode.object === expected.creationBytecode, name + " creation mismatch");
      assert.equal(keccak256(bytecode.object), expected.creationBytecodeKeccak256);
      assert.equal(sha256(deployedBytecode.object), "0x" + expected.runtimeTemplateSha256);
    }
    if (name === "LocalERC721") {
      assert.equal(bytecode.object, json("frontend/src/contracts/smokeNftArtifact.json").creationBytecode);
      assert.equal(keccak256(deployedBytecode.object), smokeRuntime);
    }
    contracts[name] = { abi, bytecode: bytecode.object, runtime: deployedBytecode.object };
  }
  for (const functionName of modules.slice(0, 5).map(name => moduleKeys[name])) {
    encodeFunctionData({ abi: contracts.AuctionHouse.abi, functionName, args: [] });
  }
  return contracts;
}

async function withAnvil(run) {
  const host = "127.0.0.1";
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once("error", reject).listen(0, host, resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  // Check a fresh, unpredictable genesis timestamp before any local mutation.
  const timestamp = randomInt(1600000000, 2000000000);
  const child = spawn("anvil", ["--host", host, "--port", String(port), "--chain-id", "31337", "--accounts", "0",
    "--timestamp", String(timestamp), "--hardfork", "cancun", "--no-cors"], { stdio: "ignore", windowsHide: true });
  const stop = () => { if (child.pid && child.exitCode === null) child.kill(); };
  process.once("exit", stop);
  let failed = false;
  child.once("error", () => { failed = true; });
  try {
    const client = createPublicClient({ cacheTime: 0, transport: http(`http://${host}:${port}`,
      { retryCount: 0, timeout: 3000, fetchOptions: { redirect: "error" } }) });
    let genesis;
    for (let i = 0; i < 100 && !failed && child.exitCode === null; i++) {
      try { genesis = await client.getBlock(); break; } catch { await delay(50); }
    }
    assert.ok(genesis && !failed && child.exitCode === null, "Could not start disposable Anvil");
    assert.equal(genesis.number, 0n);
    assert.equal(genesis.timestamp, BigInt(timestamp));
    assertLocalChainId(await client.getChainId());
    assert.match(await client.request({ method: "web3_clientVersion" }), /anvil/i);
    assert.deepEqual(await client.request({ method: "eth_accounts" }), []);
    return await run(client);
  } finally { stop(); process.off("exit", stop); }
}

async function execute(client, compiled, report) {
  const addresses = {};
  const balances = {};
  const rpc = (method, params) => client.request({ method, params });
  const read = (name, functionName, ...args) =>
    client.readContract({ address: addresses[name], abi: compiled[name].abi, functionName, args });
  const balance = address => client.getBalance({ address });
  async function fund(role) {
    balances[role] = 10n ** 18n;
    await rpc("anvil_setBalance", [actors[role], toHex(balances[role])]);
    await rpc("anvil_impersonateAccount", [actors[role]]);
  }
  for (const role of roles.slice(0, 5)) await fund(role);
  const { owner, seller, feeRecipient, bidderA } = actors;
  const house = "AuctionHouse", escrow = "EscrowVault", distribution = "DistributionVault", nft = "LocalERC721";
  const transactions = [];
  // Compare calldata, addresses and events only. Anvil keeps its own chain, sender and receipt metadata.
  const steps = walletSequence({ version: 2, chainId: 84532, sourceCommit: report.head,
    roles: { deployer: owner, finalOwner: owner, seller, bidderA, bidderB: actors.bidderB, feeRecipient } }, 0,
    json("frontend/src/contracts/testnetDeploymentArtifacts.json"), json("frontend/src/contracts/smokeNftArtifact.json"));
  let canonical;
  async function resumeRefund(checkpoint) {
    const { hash, actor, target } = JSON.parse(checkpoint);
    const reader = createPublicClient({ cacheTime: 0, transport: http(client.transport.url,
      { retryCount: 0, timeout: 3000, fetchOptions: { redirect: "error" } }) });
    assertLocalChainId(await reader.getChainId());
    const receipt = await reader.waitForTransactionReceipt({ hash, pollingInterval: 100, timeout: 5000 });
    assert.equal(getAddress(receipt.from), actors[actor]);
    assert.equal(getAddress(receipt.to), target);
    return receipt;
  }
  async function send(actor, name, fn, args = [], value = 0n, payout = 0n) {
    assertLocalChainId(await client.getChainId());
    const from = actors[actor], target = addresses[name];
    const data = fn === "create" ? encodeDeployData({ ...compiled[name], args })
      : encodeFunctionData({ abi: compiled[name].abi, functionName: fn, args });
    if (canonical) {
      const step = "T" + (transactions.length - 16);
      assert.equal(actor, ACTORS[step]);
      assert.deepEqual({ to: target, input: data, value }, canonical[step]);
    }
    const hash = await rpc("eth_sendTransaction", [{ from, ...(target ? { to: target } : {}),
      data, value: toHex(value), gas: "0x989680" }]);
    // Simulate interruption after submission. Only the serialized hash survives for
    // confirmation. Use a new RPC client and never resubmit a pending refund.
    const receipt = fn === "claimRefund"
      ? await resumeRefund(JSON.stringify({ hash, actor, target }))
      : await client.waitForTransactionReceipt({ hash, pollingInterval: 100, timeout: 5000 });
    assert.equal(receipt.status, "success", name + "." + fn);
    assert.equal(receipt.transactionHash, hash);
    assert.equal(getAddress(receipt.from), from);
    assert.equal(receipt.to ? getAddress(receipt.to) : null, target ?? null);
    assert.equal((await client.getBlock({ blockNumber: receipt.blockNumber })).hash, receipt.blockHash);
    const step = steps[transactions.length];
    if (step) {
      assert.equal(step.intent.account, from);
      assert.equal(step.intent.data, data);
      assert.equal(step.intent.to, target ?? null);
      assert.equal(step.intent.value, value);
      assert.equal(step.contractAddress, receipt.contractAddress ? getAddress(receipt.contractAddress) : null);
      assert.deepEqual(receipt.logs.map(({ topics, data }) => ({ topics, data })), step.logs);
    }
    balances[actor] += payout - value - receipt.gasUsed * receipt.effectiveGasPrice;
    assert.equal(await balance(from), balances[actor], actor + " balance after " + fn);
    transactions.push({ actor, name, fn, hash, block: receipt.blockNumber, blockHash: receipt.blockHash,
      gas: receipt.gasUsed, gasPrice: receipt.effectiveGasPrice, value, payout });
    if (fn === "create") {
      addresses[name] = getAddress(receipt.contractAddress);
      assert.ok(await client.getBytecode({ address: addresses[name] }) === compiled[name].runtime, name + " runtime");
    }
  }

  for (const name of modules) {
    await send("owner", name, "create", name === house ? [owner, ...modules.slice(0, 5).map(k => addresses[k]), feeRecipient] : [owner]);
  }
  for (const name of modules.slice(1, 4)) {
    await send("owner", name, "setAuctionHouse", [addresses[house]]);
    assert.equal(await read(name, "auctionHouse"), addresses[house]);
  }
  for (const name of modules) {
    await send("owner", name, "transferOwnership", [owner]);
    assert.equal(await read(name, "owner"), owner);
  }
  const contracts = Object.fromEntries(modules.map(name => [moduleKeys[name], addresses[name]]));
  for (const [getter, address] of Object.entries(contracts)) {
    if (getter !== "auctionHouse") assert.equal(await read(house, getter), address);
  }
  assert.equal(await read(house, "feeRecipient"), feeRecipient);
  assert.equal(await read("ParamsController", "paused"), false);
  assert.equal(await read(house, "nextAuctionId"), 1n);
  assert.equal(await balance(addresses[escrow]), 0n);
  const formula = await readFormulaIdentity(client, addresses[house], await client.getBlockNumber());
  const params = await read("ParamsController", "params");
  assertExpectedLocalParams("defaults", paramsFromTuple(params, profile), profile);
  await send("owner", nft, "create", nftArgs);
  const results = [];

  for (const scenario of scenarios) {
    const { name, bids, scores, rewards, deposits } = scenario;
    if (name === "loser-rebid") await fund("bidderC");
    const id = await read(house, "nextAuctionId");
    const tokenId = await read(nft, "nextTokenId");
    await send("owner", nft, "mint", [seller]);
    assert.equal(await read(nft, "ownerOf", tokenId), seller);
    if (name === "canonical") {
      assert.equal(tokenId, 1n);
      // Compare just the ABI and amounts to the schema 2 collector. Never relabel chain 31337.
      canonical = expectedTransactions({ schemaVersion: 2, profile, auctionId: id,
        nft: { address: addresses[nft], tokenId } }, { contracts });
    }
    await send("seller", nft, "approve", [addresses.NFTVault, tokenId]);
    await send("seller", house, "createAuction", [addresses[nft], tokenId, 10n*U, 7200n]);
    assert.equal(await read(nft, "ownerOf", tokenId), addresses.NFTVault);
    await assertParameterTupleWidths(client, contracts, id, profile, await client.getBlockNumber());
    assert.deepEqual(await read(house, "getAuctionParams", id), params);
    assert.equal(await read(house, "getAuctionFeeRecipient", id), feeRecipient);
    const caps = {};
    for (const [actor, cap] of bids) {
      await send(actor, house, "placeBid", [id, cap], cap - (caps[actor] ?? 0n));
      caps[actor] = cap;
      assert.equal(await read(escrow, "capOf", id, actors[actor]), cap);
    }
    assert.equal(await balance(addresses[escrow]), deposits);
    const participants = Object.keys(caps);
    assert.deepEqual(await read(house, "getParticipants", id), participants.map(k => actors[k]));
    for (const [index, actor] of participants.entries()) {
      assert.equal(await read(house, "bidderScores", id, actors[actor]), scores[index]);
    }
    const revert = async (block, actor, contract, fn, error, args = [id]) => {
      const data = encodeFunctionData({ abi: compiled[contract].abi, functionName: fn, args });
      await assertExactRevertCall(client, { account: actors[actor], to: addresses[contract], data, blockNumber: block.number },
        toFunctionSelector(error + "()"), fn);
    };
    await revert(await client.getBlock(), "seller", house, "finalizeAuction", "AuctionNotEnded");
    const auction = await read(house, "getAuction", id);
    assert.equal(auction.endTime - auction.startTime, 7200n);
    await rpc("evm_setNextBlockTimestamp", [Number(auction.endTime) + 1]);
    await send("seller", house, "finalizeAuction", [id]);
    const pool = rewards.reduce((sum, amount) => sum + amount, 0n);
    assert.deepEqual(await read(escrow, "settlements", id), [true, bidderA, addresses[distribution],
      caps.bidderA, scenario.seller, U, pool]);
    assert.equal(await read(escrow, "refundableAmount", id, bidderA), 0n);
    assert.equal(await read(distribution, "entitlementOf", id, bidderA), 0n);
    await send("bidderA", house, "claimNft", [id]);
    assert.equal(await read(nft, "ownerOf", tokenId), bidderA);
    for (const [index, actor] of participants.slice(1).entries()) {
      assert.equal(await read(escrow, "refundableAmount", id, actors[actor]), caps[actor]);
      assert.equal(await read(distribution, "entitlementOf", id, actors[actor]), rewards[index]);
      await send(actor, escrow, "claimRefund", [id], 0n, caps[actor]);
      // Confirm that only the refund was consumed before requesting the reward.
      assert.equal(await read(escrow, "refundClaimed", id, actors[actor]), true);
      assert.equal(await read(distribution, "claimed", id, actors[actor]), false);
      await send(actor, distribution, "claim", [id], 0n, rewards[index]);
      assert.equal(await read(distribution, "claimed", id, actors[actor]), true);
    }
    await send("seller", escrow, "withdrawSellerProceeds", [], 0n, scenario.seller);
    await send("feeRecipient", escrow, "withdrawProtocolFees", [], 0n, U);
    assert.equal(await read(escrow, "sellerCredits", seller), 0n);
    assert.equal(await read(escrow, "protocolFeeCredits", feeRecipient), 0n);
    assert.equal((await read(escrow, "settlements", id))[6], 0n);
    assert.deepEqual(await read(distribution, "distributions", id), [true, pool, pool]);
    for (const address of Object.values(addresses)) assert.equal(await balance(address), 0n);
    const block = await client.getBlock();
    await revert(block, "bidderA", house, "claimNft", "NFTAlreadyClaimed");
    await revert(block, "bidderB", escrow, "claimRefund", "RefundAlreadyClaimed");
    await revert(block, "bidderB", distribution, "claim", "RewardAlreadyClaimed");
    await revert(block, "seller", escrow, "withdrawSellerProceeds", "NothingToClaim", []);
    await revert(block, "feeRecipient", escrow, "withdrawProtocolFees", "NothingToClaim", []);
    assert.equal((await client.getBlock({ blockNumber: block.number })).hash, block.hash);
    if (canonical) {
      assert.equal(transactions.length, 28);
      report.gasByRole = {};
      for (const { actor, gas } of transactions) report.gasByRole[actor] = (report.gasByRole[actor] ?? 0n) + gas;
      canonical = undefined;
    }
    results.push({ name, id, tokenId, deposits, caps, scores, rewards, seller: scenario.seller, fee: U,
      residual: 0n, duplicateRejections: 5, finalBlock: block.hash });
  }
  return { ...report, chainId: 31337, formula, params, addresses, actors, results, transactions };
}

export async function rehearse(checkOnly = false) {
  checkLedgers();
  const compiled = artifacts();
  const git = (...args) => execFileSync("git", args, { cwd: fileURLToPath(root), encoding: "utf8" }).trim();
  const report = { scope: checkOnly ? "offline-artifacts-only" : "disposable-anvil-only", profile,
    head: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")),
    coreTree: git("rev-parse", "HEAD:src"), artifactSource: json("frontend/src/contracts/testnetDeploymentArtifacts.json").sourceCommit,
    nftCreationInputKeccak256: keccak256(encodeDeployData({ ...compiled.LocalERC721, args: nftArgs })),
    nftRuntimeKeccak256: keccak256(compiled.LocalERC721.runtime) };
  return checkOnly ? report : withAnvil(client => execute(client, compiled, report));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  assert.ok(!args.length || (args.length === 1 && ["--check-artifacts", "--check-ledgers"].includes(args[0])), "Unsupported rehearsal arguments");
  const report = args[0] === "--check-ledgers" ? checkLedgers() : await rehearse(args.length === 1);
  console.log(JSON.stringify(report, (_, v) => typeof v === "bigint" ? v.toString() : v, 2));
}
