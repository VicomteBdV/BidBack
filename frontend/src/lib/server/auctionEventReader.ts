import type { Address, PublicClient } from "viem";
import { auctionHouseAbi } from "@/contracts/auctionHouseAbi";
import type { DeploymentFile } from "@/lib/server/auctionReader";
import type { WalletActivityDiscovery } from "@/lib/walletActivity";

export const DEFAULT_WALLET_ACTIVITY_EVENT_LIMIT = 100;
export const MAX_WALLET_ACTIVITY_EVENT_LIMIT = 500;

type AuctionEventName = "AuctionCreated" | "BidPlaced" | "AuctionFinalized" | "NFTClaimed";

type AuctionEventLog = {
  address?: Address;
  removed?: boolean;
  args?: {
    auctionId?: bigint;
  };
  blockNumber?: bigint | null;
  logIndex?: number | bigint | null;
};

type EventCapableClient = {
  getContractEvents: (request: unknown) => Promise<unknown[]>;
};

export type AuctionIdDiscoveryResult = {
  ids: bigint[];
  discovery: WalletActivityDiscovery;
};

function normalizePositiveInteger(value: unknown, fallback: number, max: number) {
  if (value === undefined || value === null || value === "") return fallback;

  const parsed = typeof value === "number" ? value : Number(value);

  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;

  return Math.min(parsed, max);
}

export function normalizeWalletActivityEventLimit(value: unknown) {
  return normalizePositiveInteger(value, DEFAULT_WALLET_ACTIVITY_EVENT_LIMIT, MAX_WALLET_ACTIVITY_EVENT_LIMIT);
}

function normalizeLogIndex(value: number | bigint | null | undefined, fallback: number) {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  return fallback;
}

function eventSortValue(log: AuctionEventLog, index: number) {
  return {
    auctionId: log.args?.auctionId,
    blockNumber: log.blockNumber ?? 0n,
    logIndex: normalizeLogIndex(log.logIndex, index)
  };
}

function newestUniqueAuctionIds(logs: AuctionEventLog[], nextAuctionId: bigint, limit: number) {
  const seen = new Set<string>();

  return logs
    .map(eventSortValue)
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

type DiscoverySource = {
  client: PublicClient;
  deployment: DeploymentFile;
  nextAuctionId: bigint;
  head?: bigint;
};

function eventRange({ deployment, head }: DiscoverySource) {
  if (deployment.chainId !== 84532) return { fromBlock: 0n, toBlock: "latest" as const };
  if (typeof head !== "bigint" || head < 0n) throw new Error("Missing wallet activity block");
  return { fromBlock: head > 199n ? head - 199n : 0n, toBlock: head };
}

async function getAuctionHouseEvents(source: DiscoverySource, {
  eventName,
  args
}: {
  eventName: AuctionEventName;
  args?: Record<string, unknown>;
}) {
  const eventClient = source.client as unknown as EventCapableClient;
  const { fromBlock, toBlock } = eventRange(source);
  const address = source.deployment.contracts.auctionHouse;

  const logs = (await eventClient.getContractEvents({
    address,
    abi: auctionHouseAbi,
    eventName,
    args,
    fromBlock,
    toBlock
  })) as AuctionEventLog[];
  if (typeof toBlock === "bigint" && logs.some(log =>
    log.removed || (log.address !== undefined && log.address.toLowerCase() !== address.toLowerCase()) ||
    typeof log.blockNumber !== "bigint" || log.blockNumber < fromBlock || log.blockNumber > toBlock ||
    typeof log.args?.auctionId !== "bigint" || log.args.auctionId < 1n || log.args.auctionId >= source.nextAuctionId ||
    !Number.isSafeInteger(normalizeLogIndex(log.logIndex, -1)) || normalizeLogIndex(log.logIndex, -1) < 0
  )) throw new Error("Invalid wallet activity event window");
  return logs;
}

export async function discoverCreatedAuctionIds(source: DiscoverySource & { limit: number }) {
  const logs = await getAuctionHouseEvents(source, { eventName: "AuctionCreated" });
  return newestUniqueAuctionIds(logs, source.nextAuctionId, source.limit);
}

async function discoverWalletScopedAuctionIds(source: DiscoverySource & { wallet: Address; limit: number }) {
  const { wallet, nextAuctionId, limit } = source;
  // Finish all four queries before starting fallback reads on a partial failure.
  const reads = await Promise.allSettled([
    getAuctionHouseEvents(source, { eventName: "AuctionCreated", args: { seller: wallet } }),
    getAuctionHouseEvents(source, { eventName: "BidPlaced", args: { bidder: wallet } }),
    getAuctionHouseEvents(source, { eventName: "AuctionFinalized", args: { winner: wallet } }),
    getAuctionHouseEvents(source, { eventName: "NFTClaimed", args: { claimant: wallet } })
  ]);

  const logs = reads.flatMap(read => {
    if (read.status === "rejected") throw read.reason;
    return read.value;
  });
  return newestUniqueAuctionIds(logs, nextAuctionId, limit);
}

function boundedWarning(nextAuctionId: bigint, limit: number, prefix: string) {
  const totalKnown = nextAuctionId > 1n ? nextAuctionId - 1n : 0n;

  if (totalKnown > BigInt(limit)) {
    return `${prefix} Results are limited to ${limit} newest auction IDs out of ${totalKnown.toString()} known auctions.`;
  }

  return prefix;
}

export async function discoverWalletActivityAuctionIds(source: DiscoverySource & {
  wallet: Address;
  limit: number;
  requestedLimit: number;
}): Promise<AuctionIdDiscoveryResult> {
  const { nextAuctionId, limit, requestedLimit } = source;
  if (nextAuctionId <= 1n) {
    return {
      ids: [],
      discovery: {
        strategy: "event-scoped",
        limit,
        requestedLimit,
        returnedIds: 0
      }
    };
  }

  const bounded = eventRange(source).toBlock !== "latest";
  const newest = bounded ? fallbackAuctionIdsFromNextId(nextAuctionId, limit) : [];
  try {
    const walletScopedIds = await discoverWalletScopedAuctionIds(source);

    if (walletScopedIds.length > 0) {
      if (walletScopedIds.length < newest.length) {
        const ids = [...new Set([...walletScopedIds, ...newest])].slice(0, limit);
        return {
          ids,
          discovery: {
            strategy: "bounded-fallback", limit, requestedLimit, returnedIds: ids.length,
            warning: "Recent wallet events were supplemented with the newest auctions. Older activity may be missing."
          }
        };
      }
      return {
        ids: walletScopedIds,
        discovery: {
          strategy: "event-scoped",
          limit,
          requestedLimit,
          returnedIds: walletScopedIds.length,
          warning:
            walletScopedIds.length >= limit
              ? `Wallet-scoped event results are limited to ${limit} newest matching auction IDs.`
              : undefined
        }
      };
    }

    const generalEventIds = await discoverCreatedAuctionIds(source);

    if (generalEventIds.length > 0) {
      if (newest.some((id, i) => id !== generalEventIds[i])) {
        return {
          ids: newest,
          discovery: {
            strategy: "bounded-fallback", limit, requestedLimit, returnedIds: newest.length,
            warning: boundedWarning(nextAuctionId, limit, "Recent creation events were incomplete. Checked the newest auctions instead.")
          }
        };
      }
      return {
        ids: generalEventIds,
        discovery: {
          strategy: "general-event-window",
          limit,
          requestedLimit,
          returnedIds: generalEventIds.length,
          warning: boundedWarning(
            nextAuctionId,
            limit,
            "No wallet-scoped AuctionHouse events were found. Scanning a bounded newest-first AuctionCreated window for roles such as fee recipient snapshots."
          )
        }
      };
    }

    const fallbackIds = fallbackAuctionIdsFromNextId(nextAuctionId, limit);

    return {
      ids: fallbackIds,
      discovery: {
        strategy: "bounded-fallback",
        limit,
        requestedLimit,
        returnedIds: fallbackIds.length,
        warning: boundedWarning(
          nextAuctionId,
          limit,
          "No AuctionCreated logs were returned. Used bounded nextAuctionId fallback."
        )
      }
    };
  } catch {
    const fallbackIds = fallbackAuctionIdsFromNextId(nextAuctionId, limit);

    return {
      ids: fallbackIds,
      discovery: {
        strategy: fallbackIds.length > 0 ? "bounded-fallback" : "unavailable",
        limit,
        requestedLimit,
        returnedIds: fallbackIds.length,
        warning: boundedWarning(
          nextAuctionId,
          limit,
          "Wallet activity event scan failed; used bounded nextAuctionId fallback."
        )
      }
    };
  }
}
