#!/usr/bin/env node

import { readFile, writeFile, realpath } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPublicClient, getAddress, http, isAddress } from "viem";
import { assertValidDeploymentJson, coreContractKeys } from "./deployment-json-validator.mjs";
import { LEGACY_PROFILE, AMOUNT_RANK_PROFILE, AMOUNT_RANK_IDENTITY, assertLifecycleProfile,
  assertFormulaIdentity, assertParameterTupleWidths, readFormulaIdentity, bidderScoresAbi,
  calculateAmountRankScores, allocateAmountRankRewards } from "./local-lifecycle-core.mjs";

export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const BPS = 10_000n;
export const WEI = 10n ** 18n;
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export const PHASES = [
  "before-create",
  "after-create",
  "after-bid-a",
  "after-bid-b",
  "after-step-up",
  "after-finalize",
  "after-nft-claim",
  "after-refund",
  "after-reward",
  "after-seller-withdraw",
  "final"
];

const START_PRICE = 10n ** 16n;
const BID_A_INITIAL = 12n * 10n ** 15n;
const BID_B = 15n * 10n ** 15n;
const BID_A_FINAL = 3n * 10n ** 16n;
const STEP_UP_VALUE = 18n * 10n ** 15n;
const AUCTION_DURATION = 7_200n;

const expectedParams = {
  bidbackFeeBps: "500",
  redistributionBps: "5000",
  minParticipants: "2",
  alphaBps: "6000",
  betaBps: "3000",
  gammaBps: "1000",
  minBidIncrementBps: "500",
  perUserRewardCapBps: "4000",
  maxParticipants: "64",
  maxInteractionCount: "5",
  minAuctionDuration: "3600",
  antiSnipeWindow: "600",
  antiSnipeExtension: "600",
  maxAntiSnipeExtensions: "6",
  minExposure: "300",
  minPremiumNet: (WEI / 100n).toString(),
  efCap: WEI.toString(),
  etCap: WEI.toString(),
  iiCap: WEI.toString()
};

const ownableAbi = [{
  type: "function", name: "owner", stateMutability: "view", inputs: [],
  outputs: [{ name: "", type: "address" }]
}];

const auctionHouseAbi = [
  { type: "function", name: "nextAuctionId", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "nftVault", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "escrowVault", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "distributionVault", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "paramsController", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "reputationAdapter", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] },
  {
    type: "function", name: "getAuction", stateMutability: "view",
    inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "auction", type: "tuple", components: [
      { name: "seller", type: "address" }, { name: "nft", type: "address" },
      { name: "tokenId", type: "uint256" }, { name: "startPrice", type: "uint256" },
      { name: "startTime", type: "uint64" }, { name: "initialEndTime", type: "uint64" },
      { name: "endTime", type: "uint64" }, { name: "extensionsUsed", type: "uint8" },
      { name: "state", type: "uint8" }, { name: "highestBidder", type: "address" },
      { name: "highestBid", type: "uint256" }, { name: "participantCount", type: "uint256" },
      { name: "bidCount", type: "uint256" }, { name: "nftClaimed", type: "bool" }
    ] }]
  },
  {
    type: "function", name: "getAuctionParams", stateMutability: "view",
    inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "", type: "tuple", components: [
      { name: "bidbackFeeBps", type: "uint16" }, { name: "redistributionBps", type: "uint16" },
      { name: "minParticipants", type: "uint16" }, { name: "alphaBps", type: "uint16" },
      { name: "betaBps", type: "uint16" }, { name: "gammaBps", type: "uint16" },
      { name: "minBidIncrementBps", type: "uint16" }, { name: "perUserRewardCapBps", type: "uint16" },
      { name: "maxParticipants", type: "uint16" }, { name: "maxInteractionCount", type: "uint16" },
      { name: "minAuctionDuration", type: "uint64" }, { name: "antiSnipeWindow", type: "uint64" },
      { name: "antiSnipeExtension", type: "uint64" }, { name: "maxAntiSnipeExtensions", type: "uint8" },
      { name: "minExposure", type: "uint64" }, { name: "minPremiumNet", type: "uint256" },
      { name: "efCap", type: "uint256" }, { name: "etCap", type: "uint256" }, { name: "iiCap", type: "uint256" }
    ] }]
  },
  { type: "function", name: "getAuctionFeeRecipient", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  {
    type: "function", name: "getAuctionModules", stateMutability: "view",
    inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "", type: "tuple", components: [
      { name: "nftVault", type: "address" }, { name: "escrowVault", type: "address" },
      { name: "distributionVault", type: "address" }, { name: "reputationAdapter", type: "address" }
    ] }]
  },
  { type: "function", name: "getParticipants", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "", type: "address[]" }] },
  { type: "function", name: "getBidCount", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "", type: "uint256" }] },
  {
    type: "function", name: "getBid", stateMutability: "view",
    inputs: [{ name: "auctionId", type: "uint256" }, { name: "index", type: "uint256" }],
    outputs: [{ name: "", type: "tuple", components: [
      { name: "bidder", type: "address" }, { name: "amount", type: "uint256" }, { name: "timestamp", type: "uint64" }
    ] }]
  }
];

function selectedAuctionAbi(profile) {
  assertLifecycleProfile(profile);
  return profile === LEGACY_PROFILE ? auctionHouseAbi : auctionHouseAbi.map((entry) => entry.name === "getAuctionParams"
    ? { ...entry, outputs: [{ ...entry.outputs[0], components: [...entry.outputs[0].components, { name: "rankSoftness", type: "uint16" }] }] }
    : entry);
}
function selectedParamsAbi(profile) {
  return [{ type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bool" }] },
    { ...selectedAuctionAbi(profile).find((entry) => entry.name === "getAuctionParams"), name: "params", inputs: [] }];
}
function profileParams(profile) {
  assertLifecycleProfile(profile);
  return profile === AMOUNT_RANK_PROFILE ? { ...expectedParams, rankSoftness: "4" } : expectedParams;
}

const vaultAbi = [{ type: "function", name: "auctionHouse", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }] }];

const nftVaultAbi = [
  ...vaultAbi,
  {
    type: "function", name: "locks", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }],
    outputs: [{ name: "nft", type: "address" }, { name: "tokenId", type: "uint256" },
      { name: "seller", type: "address" }, { name: "locked", type: "bool" }, { name: "released", type: "bool" }]
  }
];

const escrowAbi = [
  ...vaultAbi,
  { type: "function", name: "capOf", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }, { name: "bidder", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "refundableAmount", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }, { name: "bidder", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "refundClaimed", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }, { name: "bidder", type: "address" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "sellerCredits", stateMutability: "view", inputs: [{ name: "seller", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "protocolFeeCredits", stateMutability: "view", inputs: [{ name: "recipient", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  {
    type: "function", name: "settlements", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }],
    outputs: [{ name: "finalized", type: "bool" }, { name: "winner", type: "address" },
      { name: "distributionVault", type: "address" }, { name: "finalPrice", type: "uint256" },
      { name: "sellerProceeds", type: "uint256" }, { name: "feeAmount", type: "uint256" },
      { name: "distributionReserve", type: "uint256" }]
  }
];

const distributionAbi = [
  ...vaultAbi,
  { type: "function", name: "distributions", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "opened", type: "bool" }, { name: "totalAssigned", type: "uint256" }, { name: "totalClaimed", type: "uint256" }] },
  { type: "function", name: "entitlementOf", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }, { name: "recipient", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "claimed", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }, { name: "recipient", type: "address" }], outputs: [{ name: "", type: "bool" }] },
  { type: "function", name: "escrowForAuction", stateMutability: "view", inputs: [{ name: "auctionId", type: "uint256" }], outputs: [{ name: "", type: "address" }] }
];

const erc721Abi = [
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  { type: "function", name: "getApproved", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "address" }] }
];

const reputationAbi = [{ type: "function", name: "reputationBps", stateMutability: "view", inputs: [{ name: "user", type: "address" }], outputs: [{ name: "", type: "uint256" }] }];

export class LifecycleVerificationError extends Error {
  constructor(step, expected, observed) {
    super(`[FAIL] ${step}: expected ${format(expected)}, observed ${format(observed)}`);
    this.name = "LifecycleVerificationError";
    this.step = step;
    this.expected = expected;
    this.observed = observed;
  }
}

function format(value) {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string") return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function field(tuple, key, index) {
  return Array.isArray(tuple) ? tuple[index] : tuple?.[key];
}

function decimal(value) {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return BigInt(value).toString();
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value).toString();
  throw new LifecycleVerificationError("decimal serialization", "bigint-compatible value", value);
}

function normalizedAddress(value) {
  return String(value).toLowerCase();
}

export function assertObserved(step, observed, expected) {
  const normalizedObserved = typeof observed === "string" && observed.startsWith("0x")
    ? normalizedAddress(observed) : observed;
  const normalizedExpected = typeof expected === "string" && expected.startsWith("0x")
    ? normalizedAddress(expected) : expected;
  if (normalizedObserved !== normalizedExpected) {
    throw new LifecycleVerificationError(step, expected, observed);
  }
}

export function assertBaseSepoliaChainId(chainId) {
  assertObserved("RPC chain ID", Number(chainId), BASE_SEPOLIA_CHAIN_ID);
}

export function validateDistinctRoleAddresses(roles) {
  const entries = ["owner", "seller", "feeRecipient", "bidderA", "bidderB"].map((role) => {
    const value = roles[role];
    if (!isAddress(value)) throw new LifecycleVerificationError(`role address ${role}`, "valid address", value);
    return [role, getAddress(value)];
  });
  const unique = new Set(entries.map(([, value]) => value.toLowerCase()));
  assertObserved("five distinct role addresses", unique.size, 5);
  return Object.fromEntries(entries);
}

export function calculateCanonicalEconomics(profile = LEGACY_PROFILE) {
  assertLifecycleProfile(profile);
  const grossPremium = BID_A_FINAL - START_PRICE;
  const protocolFee = (grossPremium * 500n) / BPS;
  const netPremium = grossPremium - protocolFee;
  const candidateDistribution = (netPremium * 5_000n) / BPS;
  const perUserCap = (candidateDistribution * 4_000n) / BPS;
  const rewardBidderB = profile === AMOUNT_RANK_PROFILE
    ? allocateAmountRankRewards({ ...calculateAmountRankScores({ bidderCount: 2, h: 4n,
      bids: [{ bidderIndex: 0, newCapWei: BID_A_INITIAL }, { bidderIndex: 1, newCapWei: BID_B },
        { bidderIndex: 0, newCapWei: BID_A_FINAL }] }), pool: candidateDistribution, winnerIndex: 0 }).rewards[1]
    : candidateDistribution < perUserCap ? candidateDistribution : perUserCap;
  return {
    startPrice: START_PRICE,
    bidderAInitialCap: BID_A_INITIAL,
    bidderBCap: BID_B,
    bidderAFinalCap: BID_A_FINAL,
    stepUpValue: STEP_UP_VALUE,
    grossPremium,
    protocolFee,
    netPremium,
    candidateDistribution,
    rewardBidderB,
    sellerProceeds: BID_A_FINAL - protocolFee - rewardBidderB,
    refundBidderB: BID_B,
    totalDeposits: BID_A_FINAL + BID_B
  };
}

function getPath(source, dottedPath) {
  return dottedPath.split(".").reduce((value, key) => value?.[key], source);
}

function expectedAuctionState(phase, roles, manifest, auctionId, nft, tokenId, profile) {
  const rank = PHASES.indexOf(phase);
  if (rank < 0) throw new LifecycleVerificationError("phase", PHASES, phase);
  const economics = calculateCanonicalEconomics(profile);
  const expected = [
    ["chainId", String(BASE_SEPOLIA_CHAIN_ID)],
    ["nextAuctionId", (BigInt(auctionId) + (rank === 0 ? 0n : 1n)).toString()],
    ["nft.owner", rank >= 6 ? roles.bidderA : rank >= 1 ? manifest.contracts.nftVault : roles.seller],
    ["escrow.balance", (rank < 2 ? 0n : rank === 2 ? BID_A_INITIAL : rank === 3 ? BID_A_INITIAL + BID_B : rank < 7 ? economics.totalDeposits : rank === 7 ? BID_A_FINAL : rank === 8 ? economics.sellerProceeds + economics.protocolFee : rank === 9 ? economics.protocolFee : 0n).toString()]
  ];
  if (rank === 0) {
    expected.push(["nft.approved", manifest.contracts.nftVault]);
    return expected;
  }

  const bidCount = rank < 2 ? 0 : rank === 2 ? 1 : rank === 3 ? 2 : 3;
  const participantCount = rank < 2 ? 0 : rank === 2 ? 1 : 2;
  const highestBidder = rank < 2 ? ZERO_ADDRESS : rank === 2 ? roles.bidderA : rank === 3 ? roles.bidderB : roles.bidderA;
  const highestBid = rank < 2 ? 0n : rank === 2 ? BID_A_INITIAL : rank === 3 ? BID_B : BID_A_FINAL;
  expected.push(
    ["auction.seller", roles.seller], ["auction.nft", nft], ["auction.tokenId", BigInt(tokenId).toString()],
    ["auction.startPrice", START_PRICE.toString()], ["auction.duration", AUCTION_DURATION.toString()],
    ["auction.extensionsUsed", "0"], ["auction.state", rank >= 5 ? "2" : "0"],
    ["auction.highestBidder", highestBidder], ["auction.highestBid", highestBid.toString()],
    ["auction.participantCount", String(participantCount)], ["auction.bidCount", String(bidCount)],
    ["participants.length", participantCount], ["bids.length", bidCount],
    ["auction.nftClaimed", rank >= 6], ["auction.feeRecipient", roles.feeRecipient],
    ["auction.modules.nftVault", manifest.contracts.nftVault],
    ["auction.modules.escrowVault", manifest.contracts.escrowVault],
    ["auction.modules.distributionVault", manifest.contracts.distributionVault],
    ["auction.modules.reputationAdapter", manifest.contracts.reputationAdapter],
    ["caps.bidderA", (rank < 2 ? 0n : rank < 4 ? BID_A_INITIAL : BID_A_FINAL).toString()],
    ["caps.bidderB", (rank < 3 ? 0n : BID_B).toString()],
    ["lock.nft", nft], ["lock.tokenId", BigInt(tokenId).toString()], ["lock.seller", roles.seller],
    ["lock.locked", rank < 6], ["lock.released", rank >= 6]
  );
  for (const [key, value] of Object.entries(profileParams(profile))) expected.push([`auction.params.${key}`, value]);
  if (participantCount >= 1) expected.push(["participants.0", roles.bidderA]);
  if (participantCount >= 2) expected.push(["participants.1", roles.bidderB]);
  if (bidCount >= 1) expected.push(["bids.0.bidder", roles.bidderA], ["bids.0.amount", BID_A_INITIAL.toString()]);
  if (bidCount >= 2) expected.push(["bids.1.bidder", roles.bidderB], ["bids.1.amount", BID_B.toString()]);
  if (bidCount >= 3) expected.push(["bids.2.bidder", roles.bidderA], ["bids.2.amount", BID_A_FINAL.toString()]);

  if (profile === AMOUNT_RANK_PROFILE) {
    const scores = calculateAmountRankScores({ bidderCount: 2, h: 4n,
      bids: [{ bidderIndex: 0, newCapWei: BID_A_INITIAL }, { bidderIndex: 1, newCapWei: BID_B },
        { bidderIndex: 0, newCapWei: BID_A_FINAL }].slice(0, bidCount) }).scores;
    expected.push(["scores.bidderA", scores[0].toString()], ["scores.bidderB", scores[1].toString()]);
  }
  const finalized = rank >= 5;
  expected.push(["settlement.finalized", finalized], ["distribution.opened", finalized]);
  if (finalized) {
    expected.push(
      ["settlement.winner", roles.bidderA], ["settlement.distributionVault", manifest.contracts.distributionVault],
      ["settlement.finalPrice", BID_A_FINAL.toString()], ["settlement.sellerProceeds", economics.sellerProceeds.toString()],
      ["settlement.feeAmount", economics.protocolFee.toString()],
      ["settlement.distributionReserve", (rank >= 8 ? 0n : economics.rewardBidderB).toString()],
      ["refunds.bidderA.amount", "0"], ["refunds.bidderB.amount", economics.refundBidderB.toString()],
      ["refunds.bidderB.claimed", rank >= 7],
      ["rewards.bidderA.entitlement", "0"], ["rewards.bidderB.entitlement", economics.rewardBidderB.toString()],
      ["rewards.bidderB.claimed", rank >= 8],
      ["distribution.totalAssigned", economics.rewardBidderB.toString()],
      ["distribution.totalClaimed", (rank >= 8 ? economics.rewardBidderB : 0n).toString()],
      ["distribution.escrow", manifest.contracts.escrowVault],
      ["credits.seller", (rank >= 9 ? 0n : economics.sellerProceeds).toString()],
      ["credits.feeRecipient", (rank >= 10 ? 0n : economics.protocolFee).toString()]
    );
  }
  return expected;
}

export function assertLifecyclePhase(snapshot, context) {
  for (const [pathName, expected] of expectedAuctionState(
    context.phase, context.roles, context.manifest, context.auctionId, context.nft, context.tokenId, context.profile
  )) {
    const observed = getPath(snapshot, pathName);
    if (observed === undefined || observed === null) {
      throw new LifecycleVerificationError(pathName, expected, "missing");
    }
    assertObserved(pathName, observed, expected);
  }
  return snapshot;
}

function serializeParams(raw, profile) {
  const keys = Object.keys(profileParams(profile));
  return Object.fromEntries(keys.map((key, index) => [key, decimal(field(raw, key, index))]));
}

function serializeAuction(raw) {
  const startTime = BigInt(field(raw, "startTime", 4));
  const initialEndTime = BigInt(field(raw, "initialEndTime", 5));
  return {
    seller: field(raw, "seller", 0), nft: field(raw, "nft", 1), tokenId: decimal(field(raw, "tokenId", 2)),
    startPrice: decimal(field(raw, "startPrice", 3)), startTime: startTime.toString(),
    initialEndTime: initialEndTime.toString(), endTime: decimal(field(raw, "endTime", 6)),
    duration: (initialEndTime - startTime).toString(), extensionsUsed: decimal(field(raw, "extensionsUsed", 7)),
    state: decimal(field(raw, "state", 8)), highestBidder: field(raw, "highestBidder", 9),
    highestBid: decimal(field(raw, "highestBid", 10)), participantCount: decimal(field(raw, "participantCount", 11)),
    bidCount: decimal(field(raw, "bidCount", 12)), nftClaimed: Boolean(field(raw, "nftClaimed", 13))
  };
}

export function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith("--") || value === undefined) {
      throw new Error("Arguments must use --name value pairs.");
    }
    if (Object.hasOwn(values, key.slice(2))) throw new Error("Duplicate argument.");
    values[key.slice(2)] = value;
  }
  if (Object.hasOwn(values, "preflight")) {
    exactKeys(values, ["preflight", "profile", "rpc-url", "source-commit", "owner", "seller", "fee-recipient", "bidder-a", "bidder-b", "output"]);
    requireEvidence(values.preflight === "before-p1" && values.profile === AMOUNT_RANK_PROFILE &&
      /^[a-f0-9]{40}$/.test(values["source-commit"]) && values["rpc-url"] && values.output, "Invalid deployment preflight arguments.");
    return values;
  }
  const required = values.session ? ["rpc-url", "session", "phase", "output"] : ["rpc-url", "auction-id", "owner", "seller", "fee-recipient", "bidder-a", "bidder-b", "nft", "token-id", "phase", "manifest", "profile"];
  for (const key of required) if (!values[key]) throw new Error(`Missing --${key}.`);
  if (values.session) {
    if (Object.keys(values).some((key) => !required.includes(key))) throw new Error("Session arguments cannot be overridden.");
  } else {
    assertLifecycleProfile(values.profile);
    if (Object.keys(values).some((key) => ![...required, "output"].includes(key))) throw new Error("Unknown argument.");
    if (!/^\d+$/.test(values["auction-id"]) || BigInt(values["auction-id"]) < 1n) throw new Error("--auction-id must be positive.");
    if (!/^\d+$/.test(values["token-id"])) throw new Error("--token-id must be non-negative.");
  }
  if (!PHASES.includes(values.phase)) throw new Error(`--phase must be one of: ${PHASES.join(", ")}.`);
  return values;
}

async function readDeploymentChecks(client, manifest, roles, profile) {
  const auctionHouseAbi = selectedAuctionAbi(profile);
  const paramsAbi = selectedParamsAbi(profile);
  const contracts = manifest.contracts;
  for (const key of coreContractKeys) {
    const code = await client.getBytecode({ address: contracts[key] });
    if (!code || code === "0x") throw new LifecycleVerificationError(`bytecode ${key}`, "present", code ?? "missing");
  }
  const owners = {};
  for (const key of coreContractKeys) {
    owners[key] = await client.readContract({ address: contracts[key], abi: ownableAbi, functionName: "owner" });
    assertObserved(`owner ${key}`, owners[key], roles.owner);
  }
  const [feeRecipient, nftVault, escrowVault, distributionVault, paramsController, reputationAdapter, paused, params] = await Promise.all([
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "feeRecipient" }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "nftVault" }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "escrowVault" }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "distributionVault" }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "paramsController" }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "reputationAdapter" }),
    client.readContract({ address: contracts.paramsController, abi: paramsAbi, functionName: "paused" }),
    client.readContract({ address: contracts.paramsController, abi: paramsAbi, functionName: "params" })
  ]);
  assertObserved("global fee recipient", feeRecipient, roles.feeRecipient);
  for (const [name, observed] of Object.entries({ nftVault, escrowVault, distributionVault, paramsController, reputationAdapter })) {
    assertObserved(`AuctionHouse.${name}`, observed, contracts[name]);
  }
  for (const key of ["nftVault", "escrowVault", "distributionVault"]) {
    const observed = await client.readContract({ address: contracts[key], abi: vaultAbi, functionName: "auctionHouse" });
    assertObserved(`${key}.auctionHouse`, observed, contracts.auctionHouse);
  }
  assertObserved("ParamsController.paused", paused, false);
  const serializedParams = serializeParams(params, profile);
  for (const [key, value] of Object.entries(profileParams(profile))) assertObserved(`Params.${key}`, serializedParams[key], value);
  return { owners, feeRecipient, paused, params: serializedParams };
}

async function readLifecycleSnapshot(client, manifest, context) {
  const auctionHouseAbi = selectedAuctionAbi(context.profile);
  const contracts = manifest.contracts;
  const auctionId = BigInt(context.auctionId);
  const tokenId = BigInt(context.tokenId);
  const [nextAuctionId, nftOwner, nftApproval, escrowBalance] = await Promise.all([
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "nextAuctionId" }),
    client.readContract({ address: context.nft, abi: erc721Abi, functionName: "ownerOf", args: [tokenId] }),
    client.readContract({ address: context.nft, abi: erc721Abi, functionName: "getApproved", args: [tokenId] }),
    client.getBalance({ address: contracts.escrowVault })
  ]);
  const snapshot = {
    chainId: String(BASE_SEPOLIA_CHAIN_ID), phase: context.phase, nextAuctionId: nextAuctionId.toString(),
    roles: context.roles, nft: { address: context.nft, tokenId: tokenId.toString(), owner: nftOwner, approved: nftApproval },
    escrow: { balance: escrowBalance.toString() }
  };
  if (context.phase === "before-create") return snapshot;

  const [auctionRaw, paramsRaw, feeRecipient, modulesRaw, participants, bidCount, capA, capB, lockRaw,
    settlementRaw, refundA, refundB, refundClaimedA, refundClaimedB, distributionRaw, entitlementA,
    entitlementB, claimedA, claimedB, distributionEscrow, sellerCredit, feeCredit, reputationB] = await Promise.all([
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "getAuction", args: [auctionId] }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "getAuctionParams", args: [auctionId] }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "getAuctionFeeRecipient", args: [auctionId] }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "getAuctionModules", args: [auctionId] }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "getParticipants", args: [auctionId] }),
    client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "getBidCount", args: [auctionId] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "capOf", args: [auctionId, context.roles.bidderA] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "capOf", args: [auctionId, context.roles.bidderB] }),
    client.readContract({ address: contracts.nftVault, abi: nftVaultAbi, functionName: "locks", args: [auctionId] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "settlements", args: [auctionId] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "refundableAmount", args: [auctionId, context.roles.bidderA] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "refundableAmount", args: [auctionId, context.roles.bidderB] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "refundClaimed", args: [auctionId, context.roles.bidderA] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "refundClaimed", args: [auctionId, context.roles.bidderB] }),
    client.readContract({ address: contracts.distributionVault, abi: distributionAbi, functionName: "distributions", args: [auctionId] }),
    client.readContract({ address: contracts.distributionVault, abi: distributionAbi, functionName: "entitlementOf", args: [auctionId, context.roles.bidderA] }),
    client.readContract({ address: contracts.distributionVault, abi: distributionAbi, functionName: "entitlementOf", args: [auctionId, context.roles.bidderB] }),
    client.readContract({ address: contracts.distributionVault, abi: distributionAbi, functionName: "claimed", args: [auctionId, context.roles.bidderA] }),
    client.readContract({ address: contracts.distributionVault, abi: distributionAbi, functionName: "claimed", args: [auctionId, context.roles.bidderB] }),
    client.readContract({ address: contracts.distributionVault, abi: distributionAbi, functionName: "escrowForAuction", args: [auctionId] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "sellerCredits", args: [context.roles.seller] }),
    client.readContract({ address: contracts.escrowVault, abi: escrowAbi, functionName: "protocolFeeCredits", args: [context.roles.feeRecipient] }),
    client.readContract({ address: contracts.reputationAdapter, abi: reputationAbi, functionName: "reputationBps", args: [context.roles.bidderB] })
  ]);
  assertObserved("bidder B reputation", decimal(reputationB), "10000");
  const auction = serializeAuction(auctionRaw);
  auction.params = serializeParams(paramsRaw, context.profile);
  auction.feeRecipient = feeRecipient;
  auction.modules = {
    nftVault: field(modulesRaw, "nftVault", 0), escrowVault: field(modulesRaw, "escrowVault", 1),
    distributionVault: field(modulesRaw, "distributionVault", 2), reputationAdapter: field(modulesRaw, "reputationAdapter", 3)
  };
  const bids = [];
  if (BigInt(bidCount) > 3n) throw new LifecycleVerificationError("bounded bid count", "at most 3", bidCount);
  for (let index = 0n; index < BigInt(bidCount); index += 1n) {
    const raw = await client.readContract({ address: contracts.auctionHouse, abi: auctionHouseAbi, functionName: "getBid", args: [auctionId, index] });
    bids.push({ bidder: field(raw, "bidder", 0), amount: decimal(field(raw, "amount", 1)), timestamp: decimal(field(raw, "timestamp", 2)) });
  }
  const scores = context.profile === AMOUNT_RANK_PROFILE ? Object.fromEntries(await Promise.all(
    ["bidderA", "bidderB"].map(async (role) => [role, decimal(await client.readContract({
      address: contracts.auctionHouse, abi: bidderScoresAbi, functionName: "bidderScores", args: [auctionId, context.roles[role]]
    }))]))) : undefined;
  return {
    ...snapshot, auction, participants, bids, ...(scores ? { scores } : {}),
    caps: { bidderA: decimal(capA), bidderB: decimal(capB) },
    lock: { nft: field(lockRaw, "nft", 0), tokenId: decimal(field(lockRaw, "tokenId", 1)), seller: field(lockRaw, "seller", 2), locked: Boolean(field(lockRaw, "locked", 3)), released: Boolean(field(lockRaw, "released", 4)) },
    settlement: { finalized: Boolean(field(settlementRaw, "finalized", 0)), winner: field(settlementRaw, "winner", 1), distributionVault: field(settlementRaw, "distributionVault", 2), finalPrice: decimal(field(settlementRaw, "finalPrice", 3)), sellerProceeds: decimal(field(settlementRaw, "sellerProceeds", 4)), feeAmount: decimal(field(settlementRaw, "feeAmount", 5)), distributionReserve: decimal(field(settlementRaw, "distributionReserve", 6)) },
    refunds: { bidderA: { amount: decimal(refundA), claimed: refundClaimedA }, bidderB: { amount: decimal(refundB), claimed: refundClaimedB } },
    rewards: { bidderA: { entitlement: decimal(entitlementA), claimed: claimedA }, bidderB: { entitlement: decimal(entitlementB), claimed: claimedB } },
    distribution: { opened: Boolean(field(distributionRaw, "opened", 0)), totalAssigned: decimal(field(distributionRaw, "totalAssigned", 1)), totalClaimed: decimal(field(distributionRaw, "totalClaimed", 2)), escrow: distributionEscrow },
    credits: { seller: decimal(sellerCredit), feeRecipient: decimal(feeCredit) },
    escrow: { balance: escrowBalance.toString() }
  };
}

export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const MANIFEST_PATH = "frontend/public/deployments/84532.json";

export function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

export function exactKeys(value, keys) {
  requireEvidence(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)),
  "Invalid or unsupported metadata fields.");
}

export function uintString(value, positive = false) {
  requireEvidence(typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) &&
    value.length <= 78 && BigInt(value) < 2n ** 256n && (!positive || BigInt(value) > 0n), "Invalid unsigned integer.");
  return value;
}

export function validateSession(session) {
  const modern = session?.schemaVersion === 2;
  exactKeys(session, ["schemaVersion", "runId", "chainId", "sourceCommit", "manifest", "auctionId", "roles", "nft",
    ...(modern ? ["profile", "expectedFormula"] : [])]);
  requireEvidence([1, 2].includes(session.schemaVersion) && session.chainId === BASE_SEPOLIA_CHAIN_ID, "Invalid session version or chain.");
  if (modern) {
    requireEvidence(session.profile === AMOUNT_RANK_PROFILE, "Invalid schema 2 profile.");
    assertFormulaIdentity(session.expectedFormula);
  }
  requireEvidence(typeof session.runId === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(session.runId), "Invalid run ID.");
  requireEvidence(typeof session.sourceCommit === "string" && /^[a-f0-9]{40}$/.test(session.sourceCommit), "Invalid source commit.");
  const wallet = modern && typeof session.manifest === "string" && /^wallet-[a-f0-9]{64}\.json$/.test(session.manifest);
  requireEvidence(session.manifest === MANIFEST_PATH || wallet, "Unsupported session manifest.");
  if (wallet) requireEvidence(session.auctionId === "1" && session.nft?.tokenId === "1", "Expected a fresh five-wallet session.");
  exactKeys(session.roles, ["owner", "seller", "feeRecipient", "bidderA", "bidderB"]);
  // Validate before calling the legacy helper, whose detailed errors echo input.
  requireEvidence(Object.values(session.roles).every((value) => isAddress(value) && value !== ZERO_ADDRESS), "Invalid role address.");
  const roles = validateDistinctRoleAddresses(session.roles);
  exactKeys(session.nft, ["address", "tokenId"]);
  requireEvidence(isAddress(session.nft.address) && session.nft.address !== ZERO_ADDRESS, "Invalid NFT address.");
  return { ...session, roles, auctionId: uintString(session.auctionId, true),
    nft: { address: getAddress(session.nft.address), tokenId: uintString(session.nft.tokenId) } };
}

export function assertSessionSource(session, root = REPO_ROOT) {
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  requireEvidence(git(["rev-parse", "HEAD"]) === session.sourceCommit, "Session source commit differs from checkout HEAD.");
  // Evidence lives outside the checkout. Include untracked files to detect uncommitted tooling.
  requireEvidence(git(["status", "--porcelain", "--untracked-files=normal"]) === "", "Session requires a clean checkout.");
}

export function manifestProvenance(bytes) {
  const manifest = JSON.parse(bytes.toString("utf8"));
  assertValidDeploymentJson(manifest, BASE_SEPOLIA_CHAIN_ID);
  exactKeys(manifest, ["chainId", "generatedAt", "source", "contracts"]);
  exactKeys(manifest.contracts, coreContractKeys);
  requireEvidence(Object.values(manifest.contracts).every((value) => isAddress(value) && value !== ZERO_ADDRESS), "Invalid core address.");
  requireEvidence(typeof manifest.generatedAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(manifest.generatedAt) && Number.isFinite(Date.parse(manifest.generatedAt)), "Invalid manifest timestamp.");
  requireEvidence(typeof manifest.source === "string" && /^foundry-broadcast:[A-Za-z0-9_.-]+$/.test(manifest.source), "Unsupported manifest source metadata.");
  return { manifest, provenance: { path: MANIFEST_PATH, generatedAt: manifest.generatedAt, source: manifest.source,
    checksumAlgorithm: "sha256", checksum: createHash("sha256").update(bytes).digest("hex") } };
}

export async function loadSession(filename, client) {
  const session = validateSession(JSON.parse(await readFile(filename, "utf8")));
  assertSessionSource(session);
  if (session.manifest !== MANIFEST_PATH) {
    const { importWalletSession } = await import("./wallet-manifest.mjs");
    return importWalletSession(client, session, filename);
  }
  return { session, ...await loadCanonicalManifest() };
}

async function loadCanonicalManifest() {
  const filenameManifest = path.join(REPO_ROOT, MANIFEST_PATH);
  requireEvidence(await realpath(filenameManifest) === filenameManifest, "Manifest must not be redirected by a symlink.");
  return manifestProvenance(await readFile(filenameManifest));
}

export function sessionContext(session, manifest, phase) {
  return { phase, roles: session.roles, manifest, auctionId: session.auctionId, nft: session.nft.address, tokenId: session.nft.tokenId,
    profile: session.schemaVersion === 1 ? LEGACY_PROFILE : session.profile };
}

export function publicBlock(block) {
  requireEvidence(block && typeof block.number === "bigint" && block.number >= 0n && /^0x[a-fA-F0-9]{64}$/.test(block.hash) &&
    typeof block.timestamp === "bigint" && block.timestamp >= 0n, "Missing or invalid block metadata.");
  return { number: block.number.toString(), hash: block.hash.toLowerCase(), timestampUtc: new Date(Number(block.timestamp) * 1000).toISOString() };
}

async function verifyPinned(client, manifest, context, blockNumber, readState) {
  assertLifecycleProfile(context.profile);
  assertBaseSepoliaChainId(await client.getChainId());
  const block = publicBlock(await client.getBlock(blockNumber === undefined ? { blockTag: "latest" } : { blockNumber }));
  // Every read observes the same block; recheck the hash to detect a reorg during collection.
  const pinned = Object.fromEntries(["getBytecode", "readContract", "getBalance", "call"].map((method) =>
    [method, (args) => client[method]({ ...args, blockNumber: BigInt(block.number) })]));
  await assertParameterTupleWidths(pinned, manifest.contracts, context.auctionId, context.profile, BigInt(block.number));
  const observedFormula = context.profile === AMOUNT_RANK_PROFILE
    ? await readFormulaIdentity(pinned, manifest.contracts.auctionHouse, BigInt(block.number)) : undefined;
  const deployment = await readDeploymentChecks(pinned, manifest, context.roles, context.profile);
  if (observedFormula) deployment.observedFormula = observedFormula;
  const state = await readState(pinned);
  requireEvidence((await client.getBlock({ blockNumber: BigInt(block.number) })).hash.toLowerCase() === block.hash, "Block changed during verification.");
  return { block, deployment, ...state };
}

export async function verifyPhase(client, manifest, context, blockNumber) {
  return verifyPinned(client, manifest, context, blockNumber, async (pinned) => {
    const nftCode = await pinned.getBytecode({ address: context.nft });
    requireEvidence(nftCode && nftCode !== "0x", "NFT bytecode missing.");
    const lifecycle = await readLifecycleSnapshot(pinned, manifest, context);
    assertLifecyclePhase(lifecycle, context);
    return { lifecycle };
  });
}

// Separate from the eleven session phases. No NFT or existing auction is needed.
export async function verifyFreshDeployment(client, manifest, inputRoles, atBlock) {
  assertValidDeploymentJson(manifest, BASE_SEPOLIA_CHAIN_ID);
  const roles = validateDistinctRoleAddresses(inputRoles);
  const contracts = coreContractKeys.map((key) => manifest.contracts[key].toLowerCase());
  const addresses = [...contracts, ...Object.values(roles).map((role) => role.toLowerCase())];
  requireEvidence(!addresses.includes(ZERO_ADDRESS) && new Set(addresses).size === addresses.length,
    "Expected distinct nonzero core and role addresses.");
  const historical = JSON.parse(await readFile(new URL(
    "../../docs/evidence/base-sepolia/2026-08-22-auction-2-bd56f90/public-evidence.json", import.meta.url), "utf8"));
  requireEvidence(coreContractKeys.every((key) => !contracts.includes(historical.contracts[key].address.toLowerCase())),
    "Historical core address reused.");

  // getAuctionParams(1) returns a default tuple before creation. Only its width is checked.
  const profile = AMOUNT_RANK_PROFILE;
  return verifyPinned(client, manifest, { roles, profile, auctionId: "1" }, atBlock, async (pinned) => {
    const nextAuctionId = await pinned.readContract({ address: manifest.contracts.auctionHouse, abi: auctionHouseAbi, functionName: "nextAuctionId" });
    const balance = await pinned.getBalance({ address: manifest.contracts.escrowVault });
    assertObserved("fresh nextAuctionId", nextAuctionId, 1n);
    assertObserved("fresh escrow balance", balance, 0n);
    return { preflight: "before-p1", profile, chainId: BASE_SEPOLIA_CHAIN_ID, roles, contracts: manifest.contracts,
      nextAuctionId: nextAuctionId.toString(), escrowBalanceWei: balance.toString(), sourceVerification: "pending-not-evidenced" };
  });
}

export function phaseEvidence(session, provenance, phase, verified, generatedAt = new Date().toISOString()) {
  return { schemaVersion: session.schemaVersion, ...(session.schemaVersion === 2 ? { profile: session.profile, expectedFormula: session.expectedFormula } : {}), runId: session.runId, sourceCommit: session.sourceCommit, chainId: session.chainId,
    auctionId: session.auctionId, phase, generatedAt, manifest: provenance, ...verified };
}

export async function writeSnapshot(filename, output) {
  await writeFile(filename, `${JSON.stringify(output, null, 2)}\n`, { flag: "wx" });
}

export async function assertExternalPreflightOutput(filename) {
  const parent = await realpath(path.dirname(path.resolve(filename)));
  const relative = path.relative(await realpath(REPO_ROOT), parent);
  requireEvidence(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative),
    "Keep deployment preflight evidence outside the checkout.");
}

export function readOnlyClient(rpcUrl) {
  const url = new URL(rpcUrl);
  requireEvidence(["http:", "https:"].includes(url.protocol) && !url.hash, "Invalid RPC URL.");
  return createPublicClient({ transport: http(rpcUrl, { retryCount: 0, timeout: 20_000 }) });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let output;
  const client = readOnlyClient(args["rpc-url"]);
  if (args.preflight) {
    const sourceCommit = args["source-commit"];
    await assertExternalPreflightOutput(args.output);
    assertSessionSource({ sourceCommit });
    const { manifest, provenance } = await loadCanonicalManifest();
    const verified = await verifyFreshDeployment(client, manifest, { owner: args.owner, seller: args.seller,
      feeRecipient: args["fee-recipient"], bidderA: args["bidder-a"], bidderB: args["bidder-b"] });
    output = { generatedAt: new Date().toISOString(), sourceCommit, manifest: provenance, ...verified };
  } else if (args.session) {
    const { session, manifest, provenance } = await loadSession(args.session, client);
    if (session.manifest !== MANIFEST_PATH) await assertExternalPreflightOutput(args.output);
    const verified = await verifyPhase(client, manifest, sessionContext(session, manifest, args.phase));
    output = phaseEvidence(session, provenance, args.phase, verified);
  } else {
    const roles = validateDistinctRoleAddresses({ owner: args.owner, seller: args.seller, feeRecipient: args["fee-recipient"], bidderA: args["bidder-a"], bidderB: args["bidder-b"] });
    requireEvidence(isAddress(args.nft), "Invalid NFT address.");
    const manifestPath = path.resolve(args.manifest);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assertValidDeploymentJson(manifest, BASE_SEPOLIA_CHAIN_ID);
    requireEvidence(!String(manifest.source).startsWith("wallet-extension"), "Use a verified wallet session.");
    const context = { phase: args.phase, roles, manifest, auctionId: args["auction-id"], nft: getAddress(args.nft), tokenId: args["token-id"], profile: args.profile };
    output = { generatedAt: new Date().toISOString(), manifestPath, profile: args.profile,
      ...(args.profile === AMOUNT_RANK_PROFILE ? { expectedFormula: AMOUNT_RANK_IDENTITY } : {}), ...await verifyPhase(client, manifest, context) };
  }
  if (args.output) await writeSnapshot(path.resolve(args.output), output);
  else console.log(JSON.stringify(output, null, 2));
  console.log(args.preflight ? "[OK] Read-only deployment preflight before P1" : `[OK] Lifecycle phase ${args.phase}`);
}

const invokedAsScript = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedAsScript) {
  main().catch((error) => {
    // Provider errors may contain URL credentials, headers, or request bodies.
    const step = error instanceof LifecycleVerificationError ? ` Lifecycle check: ${error.step}.` : "";
    console.error(`[FAIL] verifier: input, source, RPC, lifecycle or create-only output check failed.${step} No successful snapshot was confirmed.`);
    process.exitCode = 1;
  });
}
