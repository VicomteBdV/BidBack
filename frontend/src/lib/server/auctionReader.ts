import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { createPublicClient, defineChain, http, isAddress, type Address, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { auctionHouseAbi, amountRankAuctionHouseAbi } from "@/contracts/auctionHouseAbi";
import { distributionVaultAbi } from "@/contracts/distributionVaultAbi";
import { escrowVaultAbi } from "@/contracts/escrowVaultAbi";
import { readAuctionFormula, isSupportedAmountRank } from "@/lib/auctionFormula";
import { buildAuctionEconomicSummary } from "@/lib/auctionEconomics";
import { anvilChainId } from "@/lib/chains";
import type {
  AuctionDetailApiResponse,
  AuctionDiscovery,
  AuctionEconomics,
  AuctionEconomicAmount,
  AuctionSettlementReadiness,
  AuctionParamsSnapshot,
  AuctionStateValue,
  AuctionsApiResponse,
  BidderEconomics,
  DevBidderRole,
  DistributionEconomics,
  NftMetadata,
  SerializedAuction,
  SettlementEconomics
} from "@/lib/auctionTypes";
import {
  orderedCoreContractKeys,
  orderedOptionalContractKeys,
  type ContractKey,
  type DeploymentContracts
} from "@/lib/contracts";
import { formatAuctionState, ZERO_ADDRESS } from "@/lib/format";
import { readNftMetadata } from "@/lib/server/nftMetadataReader";

export type DeploymentFile = {
  chainId: number;
  generatedAt?: string;
  source?: string;
  contracts: DeploymentContracts;
};

export type LocalDeploymentFile = DeploymentFile & {
  contracts: DeploymentContracts & {
    localNft: Address;
  };
};

type DevAccountRole = "seller" | "feeRecipient" | "primary" | "secondary";

type DevAccountInfo = {
  role: DevAccountRole;
  address: Address | null;
  configured: boolean;
};

type ReadAllAuctionsOptions = {
  limit?: unknown;
  client?: PublicClient;
  deployment?: DeploymentFile;
};

type ReadAuctionsByIdsOptions = {
  client?: PublicClient;
  deployment?: DeploymentFile;
  snapshot?: { number: bigint; timestamp: bigint };
  includeNftMetadata?: boolean;
  includeSettlementReadiness?: boolean;
};

type AuctionCreatedLog = {
  args?: {
    auctionId?: bigint;
  };
  blockNumber?: bigint | null;
  logIndex?: number | bigint | null;
};

type AuctionDiscoveryResult = {
  ids: bigint[];
  discovery: AuctionDiscovery;
};

const DEFAULT_AUCTION_LIST_LIMIT = 25;
const MAX_AUCTION_LIST_LIMIT = 100;
const BASE_SEPOLIA_LOG_WINDOW = 200n;

export class AuctionNotFoundError extends Error {
  constructor(auctionId: string) {
    super(`Auction ${auctionId} not found`);
    this.name = "AuctionNotFoundError";
  }
}

function cleanEnv(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function parseChainId(value: string | undefined, fallback: number) {
  if (!value) return fallback;

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}

export function normalizeAuctionListLimit(value: unknown) {
  if (value === undefined || value === null || value === "") {
    return DEFAULT_AUCTION_LIST_LIMIT;
  }

  const parsed = typeof value === "number" ? value : Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_AUCTION_LIST_LIMIT;
  }

  return Math.min(parsed, MAX_AUCTION_LIST_LIMIT);
}

export const anvilRpcUrl = cleanEnv(process.env.ANVIL_RPC_URL) ?? "http://127.0.0.1:8545";

export const targetServerChainId = parseChainId(
  cleanEnv(process.env.BIDBACK_CHAIN_ID) ?? cleanEnv(process.env.NEXT_PUBLIC_CHAIN_ID),
  anvilChainId
);

export const targetServerRpcUrl =
  cleanEnv(process.env.BIDBACK_RPC_URL) ??
  (targetServerChainId === anvilChainId ? anvilRpcUrl : cleanEnv(process.env.NEXT_PUBLIC_WALLET_RPC_URL)) ??
  anvilRpcUrl;

export const anvilServerChain = defineChain({
  id: anvilChainId,
  name: "Anvil Local",
  nativeCurrency: {
    decimals: 18,
    name: "Ether",
    symbol: "ETH"
  },
  rpcUrls: {
    default: {
      http: [anvilRpcUrl]
    }
  }
});

export const targetServerChain = defineChain({
  id: targetServerChainId,
  name: targetServerChainId === anvilChainId ? "Anvil Local" : `BidBack Target ${targetServerChainId}`,
  nativeCurrency: {
    decimals: 18,
    name: "Ether",
    symbol: "ETH"
  },
  rpcUrls: {
    default: {
      http: [targetServerRpcUrl]
    }
  }
});

export function createAnvilPublicClient() {
  return createPublicClient({
    chain: anvilServerChain,
    transport: http(anvilRpcUrl)
  });
}

export function createTargetPublicClient() {
  return createPublicClient({
    chain: targetServerChain,
    transport: http(targetServerRpcUrl)
  });
}

export function parseAuctionId(value: string) {
  if (!/^\d+$/.test(value)) return null;

  const parsed = BigInt(value);
  if (parsed < 1n) return null;

  return parsed;
}

export function devPrivateKeyEnv(role: DevAccountRole) {
  if (role === "seller") return "ANVIL_DEV_SELLER_PRIVATE_KEY";
  if (role === "feeRecipient") return "ANVIL_DEV_FEE_RECIPIENT_PRIVATE_KEY";
  if (role === "primary") return "ANVIL_DEV_BIDDER_PRIVATE_KEY";
  return "ANVIL_DEV_SECOND_BIDDER_PRIVATE_KEY";
}

export function readOptionalDevAccount(role: DevAccountRole): DevAccountInfo {
  const envName = devPrivateKeyEnv(role);
  const privateKey = process.env[envName];

  if (!privateKey || privateKey === "0x") {
    return { role, address: null, configured: false };
  }

  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error(`${envName} must be a 32-byte hex private key.`);
  }

  return {
    role,
    address: privateKeyToAccount(privateKey as `0x${string}`).address,
    configured: true
  };
}

export function publicBidderAccountsFromParticipants(participants: readonly Address[]) {
  const primaryAddress = participants[0] ?? null;
  const secondaryAddress = participants[1] ?? null;

  return {
    primary: {
      role: "primary" as const,
      address: primaryAddress,
      configured: primaryAddress !== null
    },
    secondary: {
      role: "secondary" as const,
      address: secondaryAddress,
      configured: secondaryAddress !== null
    }
  };
}

async function resolveDeploymentPath(chainId: number) {
  const fileName = `${chainId}.json`;
  const candidates = [
    path.join(process.cwd(), "public", "deployments", fileName),
    path.join(process.cwd(), "frontend", "public", "deployments", fileName)
  ];

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next common project layout.
    }
  }

  return candidates[0];
}

function assertAddress(value: unknown, label: string): Address {
  if (typeof value === "string" && isAddress(value)) {
    return value;
  }

  throw new Error(`Deployment file is missing ${label}`);
}

async function readDeploymentFile(
  chainId: number,
  options: { requireLocalNft?: boolean } = {}
): Promise<DeploymentFile> {
  const deploymentPath = await resolveDeploymentPath(chainId);
  const raw = await readFile(deploymentPath, "utf8");
  const payload = JSON.parse(raw) as {
    chainId?: unknown;
    generatedAt?: unknown;
    source?: unknown;
    contracts?: Record<string, unknown>;
  };

  if (typeof payload.chainId !== "number") {
    throw new Error("Deployment file is missing chainId");
  }

  if (payload.chainId !== chainId) {
    throw new Error(`Deployment chainId mismatch. Expected ${chainId}, got ${payload.chainId}`);
  }

  if (!payload.contracts || typeof payload.contracts !== "object") {
    throw new Error("Deployment file is missing contracts");
  }

  const contracts: Partial<Record<ContractKey, Address>> = {};

  for (const key of orderedCoreContractKeys) {
    contracts[key] = assertAddress(payload.contracts[key], key);
  }

  for (const key of orderedOptionalContractKeys) {
    const value = payload.contracts[key];

    if (value !== undefined && value !== null) {
      contracts[key] = assertAddress(value, key);
    }
  }

  if (options.requireLocalNft && !contracts.localNft) {
    throw new Error("Deployment file is missing localNft");
  }

  return {
    chainId: payload.chainId,
    generatedAt: typeof payload.generatedAt === "string" ? payload.generatedAt : undefined,
    source: typeof payload.source === "string" ? payload.source : undefined,
    contracts: contracts as DeploymentContracts
  };
}

export async function readDeployment(chainId = targetServerChainId): Promise<DeploymentFile> {
  return readDeploymentFile(chainId);
}

export async function readTargetDeployment(): Promise<DeploymentFile> {
  return readDeployment(targetServerChainId);
}

export async function readLocalDeployment(): Promise<LocalDeploymentFile> {
  const deployment = await readDeploymentFile(anvilChainId, {
    requireLocalNft: true
  });

  return deployment as LocalDeploymentFile;
}

function getField<T>(raw: unknown, key: string, index: number): T {
  if (Array.isArray(raw)) {
    return raw[index] as T;
  }

  return (raw as Record<string, unknown>)[key] as T;
}

function toDecimalString(value: unknown) {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Math.trunc(value).toString();
  if (typeof value === "string") return value;
  return "0";
}

function toNumber(value: unknown) {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value);
  return 0;
}

function toAddress(value: unknown): Address {
  if (typeof value === "string" && isAddress(value)) {
    return value;
  }

  return ZERO_ADDRESS;
}

function toAuctionState(value: unknown): AuctionStateValue {
  const state = toNumber(value);
  if (state === 1) return 1;
  if (state === 2) return 2;
  return 0;
}

function gtZero(value: string) {
  return BigInt(value) > 0n;
}

function sameAddress(a?: string | null, b?: string | null) {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function serializeAuction(auctionId: bigint, raw: unknown, chainTimestamp: string): SerializedAuction {
  const state = toAuctionState(getField(raw, "state", 8));

  return {
    auctionId: auctionId.toString(),
    seller: toAddress(getField(raw, "seller", 0)),
    nft: toAddress(getField(raw, "nft", 1)),
    tokenId: toDecimalString(getField(raw, "tokenId", 2)),
    startPrice: toDecimalString(getField(raw, "startPrice", 3)),
    startTime: toDecimalString(getField(raw, "startTime", 4)),
    initialEndTime: toDecimalString(getField(raw, "initialEndTime", 5)),
    endTime: toDecimalString(getField(raw, "endTime", 6)),
    chainTimestamp,
    extensionsUsed: toNumber(getField(raw, "extensionsUsed", 7)),
    state,
    stateLabel: formatAuctionState(state),
    highestBidder: toAddress(getField(raw, "highestBidder", 9)),
    highestBid: toDecimalString(getField(raw, "highestBid", 10)),
    participantCount: toDecimalString(getField(raw, "participantCount", 11)),
    bidCount: toDecimalString(getField(raw, "bidCount", 12)),
    nftClaimed: Boolean(getField(raw, "nftClaimed", 13)),
    finalized: state === 2
  };
}

async function enrichAuctionsWithNftMetadata(auctions: SerializedAuction[], client: PublicClient) {
  const metadataCache = new Map<string, Promise<NftMetadata>>();

  return Promise.all(
    auctions.map(async (auction) => {
      const cacheKey = `${auction.nft.toLowerCase()}:${auction.tokenId}`;
      let metadata = metadataCache.get(cacheKey);

      if (!metadata) {
        metadata = readNftMetadata({
          client,
          nft: auction.nft,
          tokenId: auction.tokenId
        });
        metadataCache.set(cacheKey, metadata);
      }

      return {
        ...auction,
        nftMetadata: await metadata
      };
    })
  );
}

function serializeAuctionParams(raw: unknown): AuctionParamsSnapshot {
  return {
    bidbackFeeBps: toDecimalString(getField(raw, "bidbackFeeBps", 0)),
    redistributionBps: toDecimalString(getField(raw, "redistributionBps", 1)),
    minParticipants: toDecimalString(getField(raw, "minParticipants", 2)),
    alphaBps: toDecimalString(getField(raw, "alphaBps", 3)),
    betaBps: toDecimalString(getField(raw, "betaBps", 4)),
    gammaBps: toDecimalString(getField(raw, "gammaBps", 5)),
    minBidIncrementBps: toDecimalString(getField(raw, "minBidIncrementBps", 6)),
    perUserRewardCapBps: toDecimalString(getField(raw, "perUserRewardCapBps", 7)),
    maxParticipants: toDecimalString(getField(raw, "maxParticipants", 8)),
    maxInteractionCount: toDecimalString(getField(raw, "maxInteractionCount", 9)),
    minAuctionDuration: toDecimalString(getField(raw, "minAuctionDuration", 10)),
    antiSnipeWindow: toDecimalString(getField(raw, "antiSnipeWindow", 11)),
    antiSnipeExtension: toDecimalString(getField(raw, "antiSnipeExtension", 12)),
    maxAntiSnipeExtensions: toDecimalString(getField(raw, "maxAntiSnipeExtensions", 13)),
    minExposure: toDecimalString(getField(raw, "minExposure", 14)),
    minPremiumNet: toDecimalString(getField(raw, "minPremiumNet", 15)),
    efCap: toDecimalString(getField(raw, "efCap", 16)),
    etCap: toDecimalString(getField(raw, "etCap", 17)),
    iiCap: toDecimalString(getField(raw, "iiCap", 18))
  };
}

// Keep historical ABI decoding separate; tuple length alone never selects a formula.
export async function readAuctionRuleSnapshot(
  client: PublicClient, auctionHouse: Address, auctionId: bigint, blockNumber: bigint
) {
  const formula = await readAuctionFormula(client, auctionHouse, blockNumber);
  try {
    const supported = isSupportedAmountRank(formula);
    const raw = await client.readContract({
      address: auctionHouse, abi: supported ? amountRankAuctionHouseAbi : auctionHouseAbi,
      functionName: "getAuctionParams", args: [auctionId], blockNumber
    });
    const paramsSnapshot = serializeAuctionParams(raw);
    if (supported) {
      const h = getField(raw, "rankSoftness", 19);
      if ((typeof h !== "number" && typeof h !== "bigint") || BigInt(h) < 1n || BigInt(h) > 65535n) {
        throw new Error("Invalid rank softness snapshot");
      }
      paramsSnapshot.rankSoftness = BigInt(h).toString();
    }
    return { formula, paramsSnapshot, paramsSnapshotError: undefined };
  } catch {
    return { formula, paramsSnapshot: undefined, paramsSnapshotError: "Unable to read auction parameter snapshot." };
  }
}

function serializeSettlement(raw: unknown): SettlementEconomics {
  return {
    finalized: Boolean(getField(raw, "finalized", 0)),
    winner: toAddress(getField(raw, "winner", 1)),
    distributionVault: toAddress(getField(raw, "distributionVault", 2)),
    finalPrice: toDecimalString(getField(raw, "finalPrice", 3)),
    sellerProceeds: toDecimalString(getField(raw, "sellerProceeds", 4)),
    feeAmount: toDecimalString(getField(raw, "feeAmount", 5)),
    distributionReserve: toDecimalString(getField(raw, "distributionReserve", 6))
  };
}

function serializeDistribution(raw: unknown): DistributionEconomics {
  return {
    opened: Boolean(getField(raw, "opened", 0)),
    totalAssigned: toDecimalString(getField(raw, "totalAssigned", 1)),
    totalClaimed: toDecimalString(getField(raw, "totalClaimed", 2))
  };
}

function normalizeLogIndex(value: number | bigint | null | undefined, fallback: number) {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  return fallback;
}

function normalizeAuctionCreatedLogs(logs: AuctionCreatedLog[], nextAuctionId: bigint, limit: number) {
  const seen = new Set<string>();

  return logs
    .map((log, index) => ({
      auctionId: log.args?.auctionId,
      blockNumber: log.blockNumber ?? 0n,
      logIndex: normalizeLogIndex(log.logIndex, index)
    }))
    .filter((entry): entry is { auctionId: bigint; blockNumber: bigint; logIndex: number } => {
      return typeof entry.auctionId === "bigint" && entry.auctionId > 0n && entry.auctionId < nextAuctionId;
    })
    .sort((a, b) => {
      if (a.blockNumber === b.blockNumber) return b.logIndex - a.logIndex;
      return a.blockNumber > b.blockNumber ? -1 : 1;
    })
    .map((entry) => entry.auctionId)
    .filter((auctionId) => {
      const key = auctionId.toString();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}

function fallbackAuctionIdsFromNextId(nextAuctionId: bigint, limit: number) {
  const ids: bigint[] = [];

  if (nextAuctionId <= 1n) return ids;

  for (let auctionId = nextAuctionId - 1n; auctionId >= 1n && ids.length < limit; auctionId -= 1n) {
    ids.push(auctionId);

    if (auctionId === 1n) break;
  }

  return ids;
}

async function discoverAuctionIds({
  client,
  deployment,
  head,
  nextAuctionId,
  limit,
  requestedLimit
}: {
  client: PublicClient;
  deployment: DeploymentFile;
  head?: bigint;
  nextAuctionId: bigint;
  limit: number;
  requestedLimit: number;
}): Promise<AuctionDiscoveryResult> {
  function fallback(warning: string, ids = fallbackAuctionIdsFromNextId(nextAuctionId, limit)): AuctionDiscoveryResult {
    return { ids, discovery: { strategy: "nextAuctionIdFallback", limit, requestedLimit, warning } };
  }

  try {
    const logs = (await client.getContractEvents({
      address: deployment.contracts.auctionHouse,
      abi: auctionHouseAbi,
      eventName: "AuctionCreated",
      fromBlock: head !== undefined && head >= BASE_SEPOLIA_LOG_WINDOW ? head - BASE_SEPOLIA_LOG_WINDOW + 1n : 0n,
      toBlock: head ?? "latest"
    })) as unknown as AuctionCreatedLog[];

    const ids = normalizeAuctionCreatedLogs(logs, nextAuctionId, limit);

    // AuctionHouse assigns consecutive IDs. Recent logs can omit older auctions
    // even when the RPC returns a non-empty result.
    if (head !== undefined && ids.length > 0) {
      const expected = fallbackAuctionIdsFromNextId(nextAuctionId, limit);
      if (expected.some((id, index) => ids[index] !== id)) {
        return fallback("Recent events covered only part of the list. Loaded the latest auction IDs from the contract.", expected);
      }
    }

    if (ids.length > 0 || nextAuctionId <= 1n) {
      return {
        ids,
        discovery: {
          strategy: "events",
          limit,
          requestedLimit
        }
      };
    }

    return fallback("No AuctionCreated logs were returned; used bounded nextAuctionId fallback.");
  } catch {
    return fallback("AuctionCreated event scan failed; used bounded nextAuctionId fallback.");
  }
}

async function readBidderEconomics({
  auctionId,
  bidder,
  role,
  label,
  finalized,
  distributionOpened,
  readScores,
  blockNumber,
  deployment,
  client
}: {
  auctionId: bigint;
  bidder: DevAccountInfo;
  role: DevBidderRole;
  label: string;
  finalized: boolean;
  distributionOpened: boolean;
  readScores?: boolean;
  blockNumber?: bigint;
  deployment: DeploymentFile;
  client: PublicClient;
}): Promise<BidderEconomics> {
  if (!bidder.address) {
    return {
      role,
      label,
      address: null,
      configured: false,
      cap: "0",
      refundableAmount: "0",
      refundClaimed: false,
      rewardEntitlement: "0",
      rewardClaimed: false,
      canClaimRefund: false,
      canClaimReward: false
    };
  }

  const [cap, refundableAmount, refundClaimed, rewardEntitlement, rewardClaimed, score] = await Promise.all([
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "capOf",
      args: [auctionId, bidder.address]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "refundableAmount",
      args: [auctionId, bidder.address]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "refundClaimed",
      args: [auctionId, bidder.address]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.distributionVault,
      abi: distributionVaultAbi,
      functionName: "entitlementOf",
      args: [auctionId, bidder.address]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.distributionVault,
      abi: distributionVaultAbi,
      functionName: "claimed",
      args: [auctionId, bidder.address]
    }),
    readScores ? client.readContract({
      blockNumber, address: deployment.contracts.auctionHouse, abi: amountRankAuctionHouseAbi,
      functionName: "bidderScores", args: [auctionId, bidder.address]
    }).then((value) => value.toString()).catch(() => undefined) : Promise.resolve(undefined)
  ]);

  return {
    role,
    label,
    address: bidder.address,
    configured: true,
    score,
    cap: cap.toString(),
    refundableAmount: refundableAmount.toString(),
    refundClaimed,
    rewardEntitlement: rewardEntitlement.toString(),
    rewardClaimed,
    canClaimRefund: finalized && !refundClaimed && refundableAmount > 0n,
    canClaimReward: finalized && distributionOpened && !rewardClaimed && rewardEntitlement > 0n
  };
}

async function readAuctionEconomics(
  auctionId: bigint,
  auction: SerializedAuction,
  deployment: DeploymentFile,
  client: PublicClient
): Promise<AuctionEconomics> {
  const blockNumber = auction.readBlockNumber ? BigInt(auction.readBlockNumber) : undefined;
  const [globalFeeRecipient, settlementRaw, distributionRaw, participants] = await Promise.all([
    client.readContract({
      blockNumber,
      address: deployment.contracts.auctionHouse,
      abi: auctionHouseAbi,
      functionName: "feeRecipient"
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "settlements",
      args: [auctionId]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.distributionVault,
      abi: distributionVaultAbi,
      functionName: "distributions",
      args: [auctionId]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.auctionHouse,
      abi: auctionHouseAbi,
      functionName: "getParticipants",
      args: [auctionId]
    })
  ]);

  const auctionFeeRecipient = auction.auctionFeeRecipient ?? globalFeeRecipient;
  const settlement = serializeSettlement(settlementRaw);
  const distribution = serializeDistribution(distributionRaw);
  const publicBidders = publicBidderAccountsFromParticipants(participants);
  const isLocalDeployment = deployment.chainId === anvilChainId;
  const primary = isLocalDeployment ? readOptionalDevAccount("primary") : publicBidders.primary;
  const secondary = isLocalDeployment ? readOptionalDevAccount("secondary") : publicBidders.secondary;
  const sellerAccount = isLocalDeployment
    ? readOptionalDevAccount("seller")
    : { role: "seller" as const, address: auction.seller, configured: true };
  const feeAccount = isLocalDeployment
    ? readOptionalDevAccount("feeRecipient")
    : { role: "feeRecipient" as const, address: auctionFeeRecipient, configured: true };

  const [primaryBidder, secondBidder, sellerCredit, protocolFeeCredit] = await Promise.all([
    readBidderEconomics({
      auctionId,
      bidder: primary,
      role: "primary",
      label: "Bidder #1",
      finalized: settlement.finalized,
      distributionOpened: distribution.opened,
      readScores: isSupportedAmountRank(auction.formula),
      blockNumber,
      deployment,
      client
    }),
    readBidderEconomics({
      auctionId,
      bidder: secondary,
      role: "secondary",
      label: "Bidder #2",
      finalized: settlement.finalized,
      distributionOpened: distribution.opened,
      readScores: isSupportedAmountRank(auction.formula),
      blockNumber,
      deployment,
      client
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "sellerCredits",
      args: [auction.seller]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "protocolFeeCredits",
      args: [auctionFeeRecipient]
    })
  ]);

  let claimant: Address | null = null;
  let claimantRole: AuctionEconomics["nftClaim"]["claimantRole"] = null;

  if (auction.highestBidder.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
    claimant = auction.seller;
    claimantRole = "seller";
  } else {
    claimant = auction.highestBidder;
    if (sameAddress(claimant, primary.address)) claimantRole = "primary";
    else if (sameAddress(claimant, secondary.address)) claimantRole = "secondary";
    else if (sameAddress(claimant, sellerAccount.address)) claimantRole = "seller";
    else claimantRole = "unknown";
  }

  return {
    primaryBidder,
    secondBidder,
    settlement,
    distribution,
    seller: {
      address: auction.seller,
      configuredAddress: sellerAccount.address,
      configured: sellerAccount.configured,
      credit: sellerCredit.toString(),
      canWithdraw: sellerAccount.configured && sameAddress(sellerAccount.address, auction.seller) && sellerCredit > 0n
    },
    feeRecipient: {
      address: auctionFeeRecipient,
      currentGlobalAddress: globalFeeRecipient,
      configuredAddress: feeAccount.address,
      configured: feeAccount.configured,
      credit: protocolFeeCredit.toString(),
      canWithdraw: feeAccount.configured && sameAddress(feeAccount.address, auctionFeeRecipient) && protocolFeeCredit > 0n
    },
    nftClaim: {
      claimant,
      claimantRole,
      canClaim: auction.finalized && !auction.nftClaimed && claimantRole !== null && claimantRole !== "unknown"
    },
    hasLosingBidder:
      settlement.finalized &&
      (gtZero(primaryBidder.refundableAmount) || gtZero(secondBidder.refundableAmount))
  };
}

// ParamsController enforces this hard ceiling even when an auction snapshot is unavailable.
const MAX_SETTLEMENT_PARTICIPANTS = 256;
const SETTLEMENT_AUCTION_BATCH_SIZE = 2;
const SETTLEMENT_PARTICIPANT_BATCH_SIZE = 4;

async function readAuctionFeeRecipientSnapshot(
  auction: SerializedAuction,
  deployment: DeploymentFile,
  client: PublicClient
) {
  try {
    auction.auctionFeeRecipient = await client.readContract({
      address: deployment.contracts.auctionHouse,
      abi: auctionHouseAbi,
      functionName: "getAuctionFeeRecipient",
      args: [BigInt(auction.auctionId)],
      blockNumber: auction.readBlockNumber ? BigInt(auction.readBlockNumber) : undefined
    });
  } catch {
    auction.auctionFeeRecipientError = "Unable to read auction fee recipient snapshot.";
  }
}

export async function readAuctionSettlementReadiness(
  auction: SerializedAuction,
  deployment: DeploymentFile,
  client: PublicClient
): Promise<AuctionSettlementReadiness> {
  const unavailable = (): AuctionEconomicAmount => ({ status: "unavailable" });
  const known = (value: bigint): AuctionEconomicAmount => ({ status: "known", value: value.toString() });
  const result: AuctionSettlementReadiness = {
    status: "unavailable",
    participantsExpected: auction.participantCount,
    participantsRead: 0,
    refunds: unavailable(),
    redistribution: unavailable(),
    sellerWalletCredit: unavailable(),
    protocolWalletCredit: unavailable(),
    warnings: []
  };
  if (!auction.finalized || !auction.readBlockNumber) return result;

  const auctionId = BigInt(auction.auctionId);
  const blockNumber = BigInt(auction.readBlockNumber);
  // Only errors created here may supply diagnostic text; RPC errors are untrusted.
  const validationErrors = new Set<Error>();
  const invalid = (message: string) => {
    const error = new Error(message);
    validationErrors.add(error);
    return error;
  };
  const uint = (value: unknown): bigint => {
    if (typeof value !== "bigint" || value < 0n) throw invalid("Invalid economic amount.");
    return value;
  };
  const noBids = auction.participantCount === "0" && auction.highestBid === "0" &&
    sameAddress(auction.highestBidder, ZERO_ADDRESS);

  // Independent groups retain useful positive balances when another read fails.
  const reads = await Promise.allSettled([
    (async () => {
      const [participantsRead, settlementRead] = await Promise.allSettled([
        client.readContract({ address: deployment.contracts.auctionHouse, abi: auctionHouseAbi,
          functionName: "getParticipants", args: [auctionId], blockNumber }),
        client.readContract({ address: deployment.contracts.escrowVault, abi: escrowVaultAbi,
          functionName: "settlements", args: [auctionId], blockNumber })
      ]);
      if (participantsRead.status === "rejected") throw participantsRead.reason;
      if (settlementRead.status === "rejected") throw settlementRead.reason;
      const participants = participantsRead.value;
      const settlement = settlementRead.value;
      const limit = Math.min(MAX_SETTLEMENT_PARTICIPANTS, Number(auction.paramsSnapshot?.maxParticipants ?? MAX_SETTLEMENT_PARTICIPANTS));
      if (!Array.isArray(participants) || !Number.isInteger(limit) || limit < 0 ||
          participants.length > limit || BigInt(participants.length) !== BigInt(auction.participantCount) ||
          participants.some((participant) => !isAddress(participant) || sameAddress(participant, ZERO_ADDRESS)) ||
          new Set(participants.map((participant) => participant.toLowerCase())).size !== participants.length) {
        throw invalid("Participant reads are incomplete or exceed the contract limit.");
      }
      const settled = getField(settlement, "finalized", 0);
      if (settled !== true && !(noBids && settled === false)) {
        throw invalid("ETH settlement is not confirmed.");
      }
      // Each pair preserves the difference between zero and an already claimed amount.
      const refunds: PromiseSettledResult<bigint>[] = [];
      for (let offset = 0; offset < participants.length; offset += SETTLEMENT_PARTICIPANT_BATCH_SIZE) {
        refunds.push(...await Promise.allSettled(participants.slice(offset, offset + SETTLEMENT_PARTICIPANT_BATCH_SIZE).map(async (participant) => {
          // Drain both reads even on failure before starting another bounded batch.
          const [amountRead, claimedRead] = await Promise.allSettled([
            client.readContract({ address: deployment.contracts.escrowVault, abi: escrowVaultAbi,
              functionName: "refundableAmount", args: [auctionId, participant], blockNumber }),
            client.readContract({ address: deployment.contracts.escrowVault, abi: escrowVaultAbi,
              functionName: "refundClaimed", args: [auctionId, participant], blockNumber })
          ]);
          if (amountRead.status === "rejected") throw amountRead.reason;
          if (claimedRead.status === "rejected") throw claimedRead.reason;
          const amount = amountRead.value;
          const claimed = claimedRead.value;
          uint(amount);
          if (typeof claimed !== "boolean") throw invalid("Refund claim status is unavailable.");
          return claimed ? 0n : amount;
        })));
      }
      result.participantsRead = refunds.filter((read) => read.status === "fulfilled").length;
      if (refunds.some((read) => read.status === "rejected")) {
        throw invalid("Some participant refunds are unavailable.");
      }
      result.refunds = known(refunds.reduce((total, read) => total + (read.status === "fulfilled" ? read.value : 0n), 0n));
    })(),
    (async () => {
      const raw = await client.readContract({ address: deployment.contracts.distributionVault, abi: distributionVaultAbi,
        functionName: "distributions", args: [auctionId], blockNumber });
      const opened = getField(raw, "opened", 0);
      const assigned = uint(getField(raw, "totalAssigned", 1));
      const claimed = uint(getField(raw, "totalClaimed", 2));
      if (claimed > assigned || (opened !== true && !(noBids && opened === false && assigned === 0n && claimed === 0n))) {
        throw invalid("Redistribution settlement is unavailable or inconsistent.");
      }
      result.redistribution = known(assigned - claimed);
    })(),
    (async () => {
      result.sellerWalletCredit = known(uint(await client.readContract({
        address: deployment.contracts.escrowVault, abi: escrowVaultAbi,
        functionName: "sellerCredits", args: [auction.seller], blockNumber
      })));
    })(),
    (async () => {
      // Never substitute the current global fee recipient for the auction snapshot.
      if (!auction.auctionFeeRecipient) throw invalid("Auction fee recipient is unavailable.");
      result.protocolWalletCredit = known(uint(await client.readContract({
        address: deployment.contracts.escrowVault, abi: escrowVaultAbi,
        functionName: "protocolFeeCredits", args: [auction.auctionFeeRecipient], blockNumber
      })));
    })()
  ]);
  const readWarnings = [
    "Unable to read participant refunds.",
    "Unable to read redistribution settlement.",
    "Unable to read seller wallet credit.",
    "Unable to read protocol wallet credit."
  ];
  reads.forEach((read, index) => {
    if (read.status === "rejected") {
      result.warnings.push(validationErrors.has(read.reason) ? read.reason.message : readWarnings[index]);
    }
  });
  result.status = reads.every((read) => read.status === "fulfilled") ? "complete"
    : reads.every((read) => read.status === "rejected") ? "unavailable" : "partial";
  return result;
}

export async function readAuctionsByIds(auctionIds: bigint[], options: ReadAuctionsByIdsOptions = {}) {
  if (auctionIds.length === 0) {
    return [];
  }

  const deployment = options.deployment ?? (await readTargetDeployment());
  const client = options.client ?? createTargetPublicClient();

  const latestBlock = options.snapshot ?? await client.getBlock({ blockTag: "latest" });
  const rawAuctions = await Promise.all(
    auctionIds.map(async (auctionId) => ({
      auctionId,
      rawAuction: await client.readContract({
        address: deployment.contracts.auctionHouse,
        abi: auctionHouseAbi,
        functionName: "getAuction",
        args: [auctionId],
        blockNumber: latestBlock.number
      })
    }))
  );
  const chainTimestamp = latestBlock.timestamp.toString();
  const auctions: SerializedAuction[] = rawAuctions.map(({ auctionId, rawAuction }) =>
    ({ ...serializeAuction(auctionId, rawAuction, chainTimestamp), readBlockNumber: latestBlock.number?.toString() })
  );

  if (options.includeSettlementReadiness) {
    const finalizedAuctions = auctions.filter((auction) => auction.finalized);
    for (let offset = 0; offset < finalizedAuctions.length; offset += SETTLEMENT_AUCTION_BATCH_SIZE) {
      await Promise.all(finalizedAuctions.slice(offset, offset + SETTLEMENT_AUCTION_BATCH_SIZE).map(async (auction) => {
        // Missing block evidence must stay unavailable; do not fall back to moving latest reads.
        if (auction.readBlockNumber) await readAuctionFeeRecipientSnapshot(auction, deployment, client);
        auction.settlementReadiness = await readAuctionSettlementReadiness(auction, deployment, client);
      }));
    }
  }

  if (!options.includeNftMetadata) {
    return auctions;
  }

  return enrichAuctionsWithNftMetadata(auctions, client);
}

export async function readAllAuctions(options: ReadAllAuctionsOptions = {}): Promise<AuctionsApiResponse> {
  const deployment = options.deployment ?? (await readTargetDeployment());
  const client = options.client ?? createTargetPublicClient();
  const requestedLimit = options.limit === undefined || options.limit === null || options.limit === "" ? DEFAULT_AUCTION_LIST_LIMIT : Number(options.limit);
  const limit = normalizeAuctionListLimit(options.limit);

  // Keep the Base Sepolia counter, inclusive log window and rows at one height.
  let snapshot: ReadAuctionsByIdsOptions["snapshot"];
  if (deployment.chainId === 84532) {
    snapshot = await client.getBlock({ blockTag: "latest" });
    if (typeof snapshot?.number !== "bigint" || snapshot.number < 0n) throw new Error("Missing auction list block");
  }
  const nextAuctionId = await client.readContract({
    address: deployment.contracts.auctionHouse,
    abi: auctionHouseAbi,
    ...(snapshot && { blockNumber: snapshot.number }),
    functionName: "nextAuctionId"
  });

  const discoveryResult = await discoverAuctionIds({
    client,
    deployment,
    head: snapshot?.number,
    nextAuctionId,
    limit,
    requestedLimit: Number.isFinite(requestedLimit) ? requestedLimit : DEFAULT_AUCTION_LIST_LIMIT
  });

  const auctions = await readAuctionsByIds(discoveryResult.ids, {
    client,
    deployment,
    snapshot,
    includeNftMetadata: true,
    includeSettlementReadiness: true
  });

  return {
    chainId: deployment.chainId,
    auctionHouse: deployment.contracts.auctionHouse,
    nextAuctionId: nextAuctionId.toString(),
    count: auctions.length,
    discovery: discoveryResult.discovery,
    auctions
  };
}

export async function readAuctionById(auctionIdParam: string): Promise<AuctionDetailApiResponse> {
  const auctionId = parseAuctionId(auctionIdParam);

  if (!auctionId) {
    throw new AuctionNotFoundError(auctionIdParam);
  }

  const deployment = await readTargetDeployment();
  const client = createTargetPublicClient();

  const nextAuctionId = await client.readContract({
    address: deployment.contracts.auctionHouse,
    abi: auctionHouseAbi,
    functionName: "nextAuctionId"
  });

  if (auctionId >= nextAuctionId) {
    throw new AuctionNotFoundError(auctionIdParam);
  }

  const [auction] = await readAuctionsByIds([auctionId], {
    client,
    deployment
  });

  if (!auction) {
    throw new AuctionNotFoundError(auctionIdParam);
  }

  auction.nftMetadata = await readNftMetadata({
    client,
    nft: auction.nft,
    tokenId: auction.tokenId
  });

  if (auction.readBlockNumber) {
    Object.assign(auction, await readAuctionRuleSnapshot(
      client, deployment.contracts.auctionHouse, auctionId, BigInt(auction.readBlockNumber)
    ));
  } else {
    auction.formula = { status: "unavailable", auctionHouse: deployment.contracts.auctionHouse };
    auction.paramsSnapshotError = "Unable to read auction parameter snapshot at a pinned block.";
  }

  await readAuctionFeeRecipientSnapshot(auction, deployment, client);

  const economicWarnings: string[] = [];

  auction.settlementReadiness = await readAuctionSettlementReadiness(auction, deployment, client);
  economicWarnings.push(...auction.settlementReadiness.warnings);

  try {
    auction.economics = await readAuctionEconomics(auctionId, auction, deployment, client);
  } catch {
    economicWarnings.push("Unable to read detailed auction economics.");
  }

  auction.economicSummary = buildAuctionEconomicSummary(auction, {
    extraWarnings: economicWarnings
  });
  if (auction.finalized) {
    const summary = auction.economicSummary.settlement;
    summary.refundsAvailable = { ...auction.settlementReadiness.refunds,
      note: "All auction participants; unavailable if any refund read is incomplete. Refunds are separate from redistribution." };
    summary.rewardsAvailable = { ...auction.settlementReadiness.redistribution,
      note: "Total assigned redistribution minus total claimed. Redistribution is conditional and can be zero." };
    summary.sellerCredit = { ...auction.settlementReadiness.sellerWalletCredit,
      note: "Aggregate seller wallet credit across auctions, not historical attribution to this auction." };
    summary.protocolFeeCredit = { ...auction.settlementReadiness.protocolWalletCredit,
      note: "Aggregate protocol wallet credit across auctions, not historical attribution to this auction." };
  }

  return {
    chainId: deployment.chainId,
    auctionHouse: deployment.contracts.auctionHouse,
    auction
  };
}
