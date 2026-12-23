import {
  getAuctionLifecycle,
  isAuctionFinalized,
  resolveAuctionSnapshotNowSeconds,
  type AuctionTimeInput
} from "@/lib/auctionLifecycle";
import type { SerializedAuction } from "@/lib/auctionTypes";

export type AuctionStatusFilter =
  | "all"
  | "open"
  | "readyToFinalize"
  | "finalized"
  | "claimable"
  | "settled"
  | "createdByWallet"
  | "involvingWallet";

export type AuctionSortOption = "newest" | "oldest" | "endingSoon" | "highestBid";

export type AuctionFilterOptions = {
  status: AuctionStatusFilter;
  query: string;
  sort: AuctionSortOption;
  connectedWallet?: `0x${string}` | null;
  nowSeconds?: AuctionTimeInput;
};

export const auctionStatusFilterLabels: Record<AuctionStatusFilter, string> = {
  all: "All auctions",
  open: "Open",
  readyToFinalize: "Ready to finalize",
  finalized: "Finalized",
  claimable: "Claimable / withdrawable",
  settled: "Settled",
  createdByWallet: "Created by wallet",
  involvingWallet: "Involving wallet"
};

export const auctionSortLabels: Record<AuctionSortOption, string> = {
  newest: "Newest first",
  oldest: "Oldest first",
  endingSoon: "Ending soon",
  highestBid: "Highest bid / final price"
};

function parseBigInt(value?: string | bigint | number | null) {
  try {
    return typeof value === "bigint" ? value : BigInt(value ?? "0");
  } catch {
    return 0n;
  }
}

function sameAddress(a?: string | null, b?: string | null) {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

function searchValue(value?: string | number | bigint | null) {
  return String(value ?? "").toLowerCase();
}

function isWalletInvolved(auction: SerializedAuction, wallet?: `0x${string}` | null) {
  if (!wallet) return false;

  // The NFT claimant is already covered by the seller and highest bidder checks.
  return (
    sameAddress(auction.seller, wallet) ||
    sameAddress(auction.highestBidder, wallet) ||
    sameAddress(auction.auctionFeeRecipient, wallet) ||
    sameAddress(auction.economics?.feeRecipient.address, wallet) ||
    sameAddress(auction.economics?.primaryBidder.address, wallet) ||
    sameAddress(auction.economics?.secondBidder.address, wallet)
  );
}

function matchesStatus(
  auction: SerializedAuction,
  status: AuctionStatusFilter,
  connectedWallet: `0x${string}` | null | undefined,
  nowSeconds: bigint
) {
  if (status === "all") return true;
  if (status === "finalized") return isAuctionFinalized(auction);
  if (status === "createdByWallet") return sameAddress(auction.seller, connectedWallet);
  if (status === "involvingWallet") return isWalletInvolved(auction, connectedWallet);

  const lifecycle = getAuctionLifecycle(auction, nowSeconds);
  if (status === "open") return lifecycle.canBid;
  if (status === "readyToFinalize") return lifecycle.canFinalize;
  if (status === "claimable") return lifecycle.hasAnyClaimOrWithdrawal;
  if (status === "settled") return lifecycle.statusLabel === "Settled";

  return true;
}

function matchesQuery(auction: SerializedAuction, normalizedQuery: string) {
  if (!normalizedQuery) return true;

  const metadata = auction.nftMetadata;
  const fields = [
    auction.auctionId,
    `auction #${auction.auctionId}`,
    auction.nft,
    auction.tokenId,
    `#${auction.tokenId}`,
    auction.seller,
    auction.highestBidder,
    auction.auctionFeeRecipient,
    metadata?.metadataName,
    metadata?.collectionName,
    metadata?.collectionSymbol,
    metadata?.tokenUri
  ];

  return fields.some((field) => searchValue(field).includes(normalizedQuery));
}

function compareBigIntDescending(a: bigint, b: bigint) {
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

function compareBigIntAscending(a: bigint, b: bigint) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function sortAuctionsInPlace(auctions: SerializedAuction[], sort: AuctionSortOption, nowSeconds: bigint) {
  return auctions.sort((a, b) => {
    if (sort === "oldest") {
      return compareBigIntAscending(parseBigInt(a.auctionId), parseBigInt(b.auctionId));
    }

    if (sort === "endingSoon") {
      const aEnd = parseBigInt(a.endTime);
      const bEnd = parseBigInt(b.endTime);
      // Sorting includes the end timestamp and ENDED auctions, unlike bidding eligibility.
      const aActive = !isAuctionFinalized(a) && aEnd >= nowSeconds;
      const bActive = !isAuctionFinalized(b) && bEnd >= nowSeconds;

      if (aActive !== bActive) return aActive ? -1 : 1;

      const endCompare = compareBigIntAscending(aEnd, bEnd);
      if (endCompare !== 0) return endCompare;

      return compareBigIntDescending(parseBigInt(a.auctionId), parseBigInt(b.auctionId));
    }

    if (sort === "highestBid") {
      const bidCompare = compareBigIntDescending(parseBigInt(a.highestBid), parseBigInt(b.highestBid));
      if (bidCompare !== 0) return bidCompare;

      return compareBigIntDescending(parseBigInt(a.auctionId), parseBigInt(b.auctionId));
    }

    return compareBigIntDescending(parseBigInt(a.auctionId), parseBigInt(b.auctionId));
  });
}

export function filterAndSortAuctions(auctions: SerializedAuction[], options: AuctionFilterOptions) {
  const resolvedNowSeconds = resolveAuctionSnapshotNowSeconds(auctions, options.nowSeconds);
  const normalizedQuery = options.query.trim().toLowerCase();
  const filtered = auctions.filter((auction) => {
    return (
      matchesStatus(auction, options.status, options.connectedWallet, resolvedNowSeconds) &&
      matchesQuery(auction, normalizedQuery)
    );
  });

  return sortAuctionsInPlace(filtered, options.sort, resolvedNowSeconds);
}
