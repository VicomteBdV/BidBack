import { NextResponse } from "next/server";
import { isAddress, type Address, type PublicClient } from "viem";
import { auctionHouseAbi } from "@/contracts/auctionHouseAbi";
import { distributionVaultAbi } from "@/contracts/distributionVaultAbi";
import { escrowVaultAbi } from "@/contracts/escrowVaultAbi";
import type { SerializedAuction } from "@/lib/auctionTypes";
import {
  discoverWalletActivityAuctionIds,
  normalizeWalletActivityEventLimit
} from "@/lib/server/auctionEventReader";
import {
  createTargetPublicClient,
  readAuctionsByIds,
  readTargetDeployment,
  type DeploymentFile
} from "@/lib/server/auctionReader";
import { buildWalletActivity, type WalletActivityAuction, type WalletAuctionPosition } from "@/lib/walletActivity";

export const dynamic = "force-dynamic";

const SEPOLIA_BATCH_SIZE = 2;

type ReadContext = {
  deployment: DeploymentFile;
  client: PublicClient;
  blockNumber?: bigint;
};

function requestedLimit(value: string | null) {
  if (value === null || value === "") return normalizeWalletActivityEventLimit(value);

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : normalizeWalletActivityEventLimit(value);
}

function toDecimalString(value: unknown) {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") return Math.trunc(value).toString();
  if (typeof value === "string") return value;
  return "0";
}

function toBoolean(value: unknown) {
  return Boolean(value);
}

async function readGlobalCredit({
  wallet,
  functionName,
  label,
  deployment,
  client,
  blockNumber
}: ReadContext & {
  wallet: Address;
  functionName: "sellerCredits" | "protocolFeeCredits";
  label: string;
}): Promise<{ value: string; warning?: string }> {
  try {
    const value = await client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName,
      args: [wallet]
    });
    return { value: toDecimalString(value) };
  } catch {
    return {
      value: "0",
      warning: `Unable to read ${label}.`
    };
  }
}

async function readAuctionFeeRecipient({
  auction,
  deployment,
  client,
  blockNumber
}: ReadContext & {
  auction: SerializedAuction;
}): Promise<Address | undefined> {
  try {
    return (await client.readContract({
      blockNumber,
      address: deployment.contracts.auctionHouse,
      abi: auctionHouseAbi,
      functionName: "getAuctionFeeRecipient",
      args: [BigInt(auction.auctionId)]
    })) as Address;
  } catch {
    // The global recipient can change after creation. It cannot prove a historical role.
    if (deployment.chainId === 84532) return undefined;
    return (await client.readContract({
      blockNumber,
      address: deployment.contracts.auctionHouse,
      abi: auctionHouseAbi,
      functionName: "feeRecipient"
    })) as Address;
  }
}

async function readWalletPosition({
  auction,
  wallet,
  auctionFeeRecipient,
  deployment,
  client,
  blockNumber
}: ReadContext & {
  auction: SerializedAuction;
  wallet: Address;
  auctionFeeRecipient: Address | undefined;
}): Promise<WalletAuctionPosition> {
  const auctionId = BigInt(auction.auctionId);

  // Drain sibling reads even on failure before starting another batch.
  const reads = await Promise.allSettled([
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "capOf",
      args: [auctionId, wallet]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "refundableAmount",
      args: [auctionId, wallet]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.escrowVault,
      abi: escrowVaultAbi,
      functionName: "refundClaimed",
      args: [auctionId, wallet]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.distributionVault,
      abi: distributionVaultAbi,
      functionName: "entitlementOf",
      args: [auctionId, wallet]
    }),
    client.readContract({
      blockNumber,
      address: deployment.contracts.distributionVault,
      abi: distributionVaultAbi,
      functionName: "claimed",
      args: [auctionId, wallet]
    })
  ]);

  const [cap, refundableAmount, refundClaimed, rewardEntitlement, rewardClaimed] = reads.map(read => {
    if (read.status === "rejected") throw read.reason;
    return read.value;
  });

  return {
    cap: toDecimalString(cap),
    refundableAmount: toDecimalString(refundableAmount),
    refundClaimed: toBoolean(refundClaimed),
    rewardEntitlement: toDecimalString(rewardEntitlement),
    rewardClaimed: toBoolean(rewardClaimed),
    auctionFeeRecipient,
    isAuctionFeeRecipient: wallet.toLowerCase() === auctionFeeRecipient?.toLowerCase()
  };
}

async function enrichAuctionForWallet({
  auction,
  wallet,
  deployment,
  client,
  blockNumber
}: ReadContext & {
  auction: SerializedAuction;
  wallet: Address;
}): Promise<WalletActivityAuction> {
  try {
    const auctionFeeRecipient = await readAuctionFeeRecipient({ auction, deployment, client, blockNumber });
    const walletPosition = await readWalletPosition({ auction, wallet, auctionFeeRecipient, deployment, client, blockNumber });

    return {
      ...auction,
      auctionFeeRecipient,
      auctionFeeRecipientError: auctionFeeRecipient ? undefined : "Unable to read auction fee recipient snapshot.",
      walletPosition
    };
  } catch {
    return {
      ...auction,
      walletPositionError: "Unable to read wallet position for this auction."
    };
  }
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const walletParam = searchParams.get("wallet");
    const limitParam = searchParams.get("limit");

    if (!walletParam || !isAddress(walletParam)) {
      return NextResponse.json(
        {
          error: "A valid wallet address is required."
        },
        {
          status: 400
        }
      );
    }

    const wallet = walletParam as Address;
    const deployment = await readTargetDeployment();
    const client = createTargetPublicClient();
    const limit = normalizeWalletActivityEventLimit(limitParam);
    const snapshot = deployment.chainId === 84532 ? await client.getBlock({ blockTag: "latest" }) : undefined;
    if (deployment.chainId === 84532 && (typeof snapshot?.number !== "bigint" || snapshot.number < 0n ||
        typeof snapshot.timestamp !== "bigint" || snapshot.timestamp < 0n)) {
      throw new Error("Missing wallet activity block");
    }
    const blockNumber = snapshot?.number;
    const nextAuctionId = (await client.readContract({
      blockNumber,
      address: deployment.contracts.auctionHouse,
      abi: auctionHouseAbi,
      functionName: "nextAuctionId"
    })) as bigint;

    if (typeof nextAuctionId !== "bigint" || nextAuctionId < 1n) throw new Error("Invalid auction counter");
    const discoveryResult = await discoverWalletActivityAuctionIds({
      client,
      deployment,
      nextAuctionId,
      head: blockNumber,
      wallet,
      limit,
      requestedLimit: requestedLimit(limitParam)
    });
    // Each position fans out to five vault calls. Bound batches without changing ID order.
    const auctions: WalletActivityAuction[] = [];
    const ids = discoveryResult.ids;
    const batchSize = snapshot ? SEPOLIA_BATCH_SIZE : limit;
    for (let offset = 0; offset < ids.length; offset += batchSize) {
      const rows = await readAuctionsByIds(ids.slice(offset, offset + batchSize), {
        client, deployment, snapshot, includeNftMetadata: false
      });
      const batch = await Promise.all(rows.map(auction =>
        enrichAuctionForWallet({ auction, wallet, deployment, client, blockNumber })
      ));
      auctions.push(...batch);
    }
    const [sellerCredit, protocolFeeCredit] = await Promise.all([
      readGlobalCredit({
        blockNumber,
        wallet,
        functionName: "sellerCredits",
        label: "global seller proceeds credit",
        deployment,
        client
      }),
      readGlobalCredit({
        blockNumber,
        wallet,
        functionName: "protocolFeeCredits",
        label: "global protocol fees credit",
        deployment,
        client
      })
    ]);
    const activityWarnings = [
      discoveryResult.discovery.warning,
      ...auctions.map(auction => auction.auctionFeeRecipientError
        ? `Auction #${auction.auctionId}: ${auction.auctionFeeRecipientError}` : undefined),
      sellerCredit.warning,
      protocolFeeCredit.warning
    ].filter((warning): warning is string => Boolean(warning));

    return NextResponse.json({
      chainId: deployment.chainId,
      auctionHouse: deployment.contracts.auctionHouse,
      wallet,
      count: auctions.length,
      discovery: discoveryResult.discovery,
      activity: buildWalletActivity(auctions, wallet, undefined, {
        globalCredits: {
          sellerCredit: sellerCredit.value,
          protocolFeeCredit: protocolFeeCredit.value
        },
        partial: activityWarnings.length > 0,
        warnings: activityWarnings
      })
    });
  } catch {
    return NextResponse.json(
      {
        error: "Unable to read wallet activity"
      },
      {
        status: 503
      }
    );
  }
}
