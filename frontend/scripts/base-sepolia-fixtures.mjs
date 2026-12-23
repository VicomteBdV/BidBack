import assert from "node:assert/strict";
import { toFunctionSelector } from "viem";
import { LEGACY_PROFILE, AMOUNT_RANK_PROFILE, AMOUNT_RANK_IDENTITY, SCORE_SCALE, MAX_AMOUNT,
  calculateAmountRankScores } from "./local-lifecycle-core.mjs";
import { BASE_SEPOLIA_CHAIN_ID, calculateCanonicalEconomics } from "./verify-base-sepolia-lifecycle.mjs";

// Shared mock data only. Importing a test module would register its tests again.
export { address, roles, manifest, context, snapshot };

const address = (suffix) => `0x${suffix.toString(16).padStart(40, "0")}`;
const roles = { owner: address(1), seller: address(2), feeRecipient: address(3), bidderA: address(4), bidderB: address(5) };
const manifest = { chainId: BASE_SEPOLIA_CHAIN_ID, contracts: { auctionHouse: address(10), nftVault: address(11), escrowVault: address(12), distributionVault: address(13), paramsController: address(14), reputationAdapter: address(15) } };
const context = (phase, profile = LEGACY_PROFILE) => ({ phase, profile, roles, manifest, auctionId: "7", nft: address(20), tokenId: "1" });

function baseAuction(profile = LEGACY_PROFILE) {
  return {
    seller: roles.seller, nft: address(20), tokenId: "1", startPrice: "10000000000000000",
    duration: "7200", extensionsUsed: "0", state: "0", highestBidder: address(0), highestBid: "0",
    participantCount: "0", bidCount: "0", nftClaimed: false, feeRecipient: roles.feeRecipient,
    modules: { nftVault: manifest.contracts.nftVault, escrowVault: manifest.contracts.escrowVault, distributionVault: manifest.contracts.distributionVault, reputationAdapter: manifest.contracts.reputationAdapter },
    params: { ...(profile === AMOUNT_RANK_PROFILE ? { rankSoftness: "4" } : {}), bidbackFeeBps: "500", redistributionBps: "5000", minParticipants: "2", alphaBps: "6000", betaBps: "3000", gammaBps: "1000", minBidIncrementBps: "500", perUserRewardCapBps: "4000", maxParticipants: "64", maxInteractionCount: "5", minAuctionDuration: "3600", antiSnipeWindow: "600", antiSnipeExtension: "600", maxAntiSnipeExtensions: "6", minExposure: "300", minPremiumNet: "10000000000000000", efCap: "1000000000000000000", etCap: "1000000000000000000", iiCap: "1000000000000000000" }
  };
}

function snapshot(phase, profile = LEGACY_PROFILE) {
  const rank = ["before-create", "after-create", "after-bid-a", "after-bid-b", "after-step-up", "after-finalize", "after-nft-claim", "after-refund", "after-reward", "after-seller-withdraw", "final"].indexOf(phase);
  const economics = calculateCanonicalEconomics(profile);
  const result = { chainId: "84532", nextAuctionId: rank === 0 ? "7" : "8", nft: { owner: rank >= 6 ? roles.bidderA : rank >= 1 ? manifest.contracts.nftVault : roles.seller, approved: rank === 0 ? manifest.contracts.nftVault : address(0) }, escrow: { balance: "0" } };
  if (rank === 0) return result;
  result.auction = baseAuction(profile); result.participants = []; result.bids = [];
  result.caps = { bidderA: "0", bidderB: "0" };
  result.lock = { nft: address(20), tokenId: "1", seller: roles.seller, locked: rank < 6, released: rank >= 6 };
  result.settlement = { finalized: false }; result.distribution = { opened: false };
  if (rank >= 2) { result.auction.highestBidder = roles.bidderA; result.auction.highestBid = economics.bidderAInitialCap.toString(); result.auction.participantCount = "1"; result.auction.bidCount = "1"; result.participants = [roles.bidderA]; result.bids = [{ bidder: roles.bidderA, amount: economics.bidderAInitialCap.toString() }]; result.caps.bidderA = economics.bidderAInitialCap.toString(); result.escrow.balance = economics.bidderAInitialCap.toString(); }
  if (rank >= 3) { result.auction.highestBidder = roles.bidderB; result.auction.highestBid = economics.bidderBCap.toString(); result.auction.participantCount = "2"; result.auction.bidCount = "2"; result.participants.push(roles.bidderB); result.bids.push({ bidder: roles.bidderB, amount: economics.bidderBCap.toString() }); result.caps.bidderB = economics.bidderBCap.toString(); result.escrow.balance = (economics.bidderAInitialCap + economics.bidderBCap).toString(); }
  if (rank >= 4) { result.auction.highestBidder = roles.bidderA; result.auction.highestBid = economics.bidderAFinalCap.toString(); result.auction.bidCount = "3"; result.bids.push({ bidder: roles.bidderA, amount: economics.bidderAFinalCap.toString() }); result.caps.bidderA = economics.bidderAFinalCap.toString(); result.escrow.balance = economics.totalDeposits.toString(); }
  if (rank >= 5) {
    result.auction.state = "2"; result.auction.nftClaimed = rank >= 6;
    result.settlement = { finalized: true, winner: roles.bidderA, distributionVault: manifest.contracts.distributionVault, finalPrice: economics.bidderAFinalCap.toString(), sellerProceeds: economics.sellerProceeds.toString(), feeAmount: economics.protocolFee.toString(), distributionReserve: rank >= 8 ? "0" : economics.rewardBidderB.toString() };
    result.refunds = { bidderA: { amount: "0", claimed: false }, bidderB: { amount: economics.refundBidderB.toString(), claimed: rank >= 7 } };
    result.rewards = { bidderA: { entitlement: "0", claimed: false }, bidderB: { entitlement: economics.rewardBidderB.toString(), claimed: rank >= 8 } };
    result.distribution = { opened: true, totalAssigned: economics.rewardBidderB.toString(), totalClaimed: rank >= 8 ? economics.rewardBidderB.toString() : "0", escrow: manifest.contracts.escrowVault };
    result.credits = { seller: rank >= 9 ? "0" : economics.sellerProceeds.toString(), feeRecipient: rank >= 10 ? "0" : economics.protocolFee.toString() };
    result.escrow.balance = rank < 7 ? economics.totalDeposits.toString() : rank === 7 ? economics.bidderAFinalCap.toString() : rank === 8 ? (economics.sellerProceeds + economics.protocolFee).toString() : rank === 9 ? economics.protocolFee.toString() : "0";
  }
  if (profile === AMOUNT_RANK_PROFILE) {
    const scores = calculateAmountRankScores({ bidderCount: 2, h: 4n,
      bids: result.bids.map((bid) => ({ bidderIndex: bid.bidder === roles.bidderA ? 0 : 1, newCapWei: BigInt(bid.amount) })) }).scores;
    result.scores = { bidderA: scores[0].toString(), bidderB: scores[1].toString() };
  }
  return result;
}

export function lifecycleClient(profile = LEGACY_PROFILE) {
  const pinnedReads = [];
  const blockHash = (number) => `0x${number.toString(16).padStart(64, "0")}`;
  const client = {
    pinnedReads,
    rawWidth: profile === AMOUNT_RANK_PROFILE ? 640 : 608,
    identity: { FORMULA_ID: AMOUNT_RANK_IDENTITY.formulaId, ARITHMETIC_ID: AMOUNT_RANK_IDENTITY.arithmeticId,
      ROUNDING_ID: AMOUNT_RANK_IDENTITY.roundingId, SCORE_SCALE, MAX_AMOUNT },
    async call(args) {
      pinnedReads.push(args.blockNumber);
      assert.ok([toFunctionSelector("params()"), toFunctionSelector("getAuctionParams(uint256)")].includes(args.data.slice(0, 10)));
      return { data: `0x${"00".repeat(client.rawWidth)}` };
    },
    async getChainId() { return 84532; },
    async getBlock({ blockNumber = 112n } = {}) { return { number: blockNumber, hash: blockHash(blockNumber), timestamp: 1800000000n + blockNumber }; },
    async getBytecode(args) { pinnedReads.push(args.blockNumber); return "0x6000"; },
    async getBalance(args) { pinnedReads.push(args.blockNumber); return BigInt(snapshotForBlock(args.blockNumber, profile).escrow.balance); },
    async readContract(args) {
      pinnedReads.push(args.blockNumber);
      const s = snapshotForBlock(args.blockNumber, profile);
      const bidder = String(args.args?.[1]).toLowerCase() === roles.bidderA.toLowerCase() ? "bidderA" : "bidderB";
      const fn = args.functionName;
      if (Object.hasOwn(client.identity, fn)) return client.identity[fn];
      if (fn === "bidderScores") return BigInt(s.scores[bidder]);
      if (fn === "owner") return roles.owner;
      if (fn === "feeRecipient" || fn === "getAuctionFeeRecipient") return roles.feeRecipient;
      if (fn === "auctionHouse") return manifest.contracts.auctionHouse;
      if (Object.hasOwn(manifest.contracts, fn)) return manifest.contracts[fn];
      if (fn === "paused") return false;
      if (fn === "params" || fn === "getAuctionParams") {
        const entry = args.abi.find((item) => item.name === fn);
        assert.equal(entry.outputs[0].components.length, profile === AMOUNT_RANK_PROFILE ? 20 : 19);
        return baseAuction(profile).params;
      }
      if (fn === "nextAuctionId") return BigInt(s.nextAuctionId);
      if (fn === "ownerOf") return s.nft.owner;
      if (fn === "getApproved") return s.nft.approved;
      if (fn === "getAuction") return { ...s.auction, startTime: 1800000000n, initialEndTime: 1800007200n, endTime: 1800007200n };
      if (fn === "getAuctionModules") return s.auction.modules;
      if (fn === "getParticipants") return s.participants;
      if (fn === "getBidCount") return BigInt(s.bids.length);
      if (fn === "getBid") return { ...s.bids[Number(args.args[1])], timestamp: 1800000000n + args.args[1] };
      if (fn === "capOf") return BigInt(s.caps[bidder]);
      if (fn === "locks") return s.lock;
      if (fn === "settlements") return { winner: address(0), distributionVault: address(0), finalPrice: "0", sellerProceeds: "0", feeAmount: "0", distributionReserve: "0", ...s.settlement };
      if (fn === "refundableAmount") return BigInt(s.refunds?.[bidder]?.amount ?? "0");
      if (fn === "refundClaimed") return s.refunds?.[bidder]?.claimed ?? false;
      if (fn === "distributions") return { totalAssigned: "0", totalClaimed: "0", ...s.distribution };
      if (fn === "entitlementOf") return BigInt(s.rewards?.[bidder]?.entitlement ?? "0");
      if (fn === "claimed") return s.rewards?.[bidder]?.claimed ?? false;
      if (fn === "escrowForAuction") return s.distribution.escrow ?? address(0);
      if (fn === "sellerCredits") return BigInt(s.credits?.seller ?? "0");
      if (fn === "protocolFeeCredits") return BigInt(s.credits?.feeRecipient ?? "0");
      if (fn === "reputationBps") return 10000n;
      throw new Error(`Unexpected fixture read: ${fn}`);
    }
  };
  return client;
}

function snapshotForBlock(number, profile) {
  const phases = ["before-create", "after-create", "after-bid-a", "after-bid-b", "after-step-up", "after-finalize", "after-nft-claim", "after-refund", "after-reward", "after-seller-withdraw", "final"];
  return snapshot(phases[Math.min(10, Number(number) - 101)], profile);
}
