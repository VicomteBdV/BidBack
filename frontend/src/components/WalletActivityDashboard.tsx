"use client";

import React, { useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { ModeBadge } from "@/components/ModeBadge";
import { TechnicalDisclosure } from "@/components/TechnicalDisclosure";
import { WalletActionQueueSection } from "@/components/WalletActionQueueSection";
import { EmptyState } from "@/components/ui/EmptyState";
import { StateNotice } from "@/components/ui/StateNotice";
import { targetChainId, targetChainLabel } from "@/lib/chains";
import { formatEth, shortenAddress } from "@/lib/format";
import type {
  WalletActivityApiResponse,
  WalletActivityDiscoveryStrategy,
  WalletActivitySummary
} from "@/lib/walletActivity";

const WALLET_ACTIVITY_LIMIT = 100;

const discoveryLabels: Record<WalletActivityDiscoveryStrategy, string> = {
  "event-scoped": "Wallet events",
  "general-event-window": "General event window",
  "bounded-fallback": "Bounded fallback",
  unavailable: "Unavailable"
};

type ActivityCard = {
  label: string;
  value: string | number;
  detail?: string;
};

function cardItems(activity: WalletActivitySummary): ActivityCard[] {
  return [
    { label: "Auctions created", value: activity.createdAuctions },
    { label: "Active bids", value: activity.activeBids },
    { label: "Won", value: activity.wonAuctions },
    {
      label: "Lost / refund available",
      value: activity.claimableRefunds || activity.lostAuctions,
      detail: activity.claimableRefunds > 0 ? formatEth(activity.totalRefundableAmount) : undefined
    },
    {
      label: "Rewards available",
      value: activity.claimableRewards,
      detail: activity.claimableRewards > 0 ? formatEth(activity.totalRewardEntitlement) : undefined
    },
    {
      label: "Seller proceeds available",
      value: activity.withdrawableSellerProceeds,
      detail: activity.withdrawableSellerProceeds > 0 ? formatEth(activity.sellerProceedsAvailable) : undefined
    },
    {
      label: "Protocol fees available",
      value: activity.withdrawableProtocolFees,
      detail: activity.withdrawableProtocolFees > 0 ? formatEth(activity.protocolFeesAvailable) : undefined
    }
  ];
}

export function WalletActivityDashboard() {
  const { address, chainId, connector, isConnected } = useAccount();
  const wallet = isConnected ? address : undefined;
  // Reset the whole view before painting another wallet, including on reconnect.
  return <ActivitySession key={wallet ? `${connector?.uid}:${wallet.toLowerCase()}` : "offline"}
    address={wallet} chainId={chainId} />;
}

function ActivitySession({ address, chainId }: { address?: `0x${string}`; chainId?: number }) {
  const isConnected = Boolean(address);
  const [data, setData] = useState<WalletActivityApiResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(isConnected);
  const [revision, setRevision] = useState(0);
  const wrongNetwork = isConnected && chainId !== targetChainId;

  useEffect(() => {
    if (!address) return;
    const controller = new AbortController();
    const { signal } = controller;

    async function loadActivity(wallet: string) {
      setIsLoading(true);
      setError(null);
      try {
        const response = await fetch(
          `/api/wallet-activity?wallet=${encodeURIComponent(wallet)}&limit=${WALLET_ACTIVITY_LIMIT}`,
          { cache: "no-store", signal }
        );
        if (!response.ok) throw new Error();
        const payload: WalletActivityApiResponse | null = await response.json();
        if (signal.aborted) return;
        // The dashboard reads the configured target even when the wallet is on another chain.
        if (payload?.chainId !== targetChainId || payload.wallet?.toLowerCase() !== wallet.toLowerCase() ||
            payload.activity?.wallet?.toLowerCase() !== wallet.toLowerCase()) {
          throw new Error();
        }
        setData(payload);
      } catch {
        if (signal.aborted) return;
        setData(null);
        setError("Unable to verify activity for this wallet. Select Refresh activity to try again.");
      } finally {
        if (!signal.aborted) setIsLoading(false);
      }
    }

    void loadActivity(address);
    return () => controller.abort();
  }, [address, revision]);

  const cards = useMemo(() => (data ? cardItems(data.activity) : []), [data]);
  const activityWarnings = useMemo(
    () =>
      data
        ? [...new Set(data.activity.actionQueue.warnings)].filter((warning) => warning !== data.discovery.warning)
        : [],
    [data]
  );

  return (
    <section aria-busy={isLoading} className="activity-ledger transaction-studio-activity min-w-0">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <p className="premium-eyebrow">Your next move / Transaction studio</p>
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="editorial-title mt-1 text-3xl">My activity</h2>
            <ModeBadge variant="read-only" />
          </div>
          <p className="mt-1 max-w-3xl text-sm leading-6 text-slate-400">
            Start with available actions, then follow the auctions linked to your wallet. This view covers a bounded set of auction reads.
          </p>
          <p className="transaction-studio-activity-wallet">
            <span>Viewing wallet</span> <strong>{address ? shortenAddress(address) : "Not connected"}</strong>
            <span>Target</span> <strong>{targetChainLabel}</strong>
          </p>
          {data ? (
            <dl className="activity-headline-stats mt-3">
              <div>
                <dt>Actions available</dt>
                <dd>{data.activity.actionQueue.availableActionCount}</dd>
              </div>
              <div>
                <dt>Related auctions</dt>
                <dd>{data.activity.actionQueue.relatedAuctionCount}</dd>
              </div>
            </dl>
          ) : null}
        </div>

        <button
          type="button"
          onClick={() => setRevision((value) => value + 1)}
          disabled={!isConnected || isLoading}
          className="transaction-studio-activity-refresh inline-flex min-h-11 w-full items-center justify-center rounded-md border border-slate-700 px-4 text-sm font-semibold text-slate-100 transition hover:border-slate-500 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {isLoading ? "Loading..." : "Refresh activity"}
        </button>
      </div>

      {!isConnected ? (
        <EmptyState className="mt-5">
          Connect a wallet to see auctions and actions related to your address. The read-only deployment and auction list remain available without a wallet.
        </EmptyState>
      ) : null}

      {wrongNetwork ? (
        <StateNotice tone="warning" title="Wallet is on a different network" className="mt-5">
          Wallet connected, but not on the target chain ({targetChainLabel}). The read-only classification remains visible; switch network before signing wallet actions.
        </StateNotice>
      ) : null}

      {data?.discovery.warning ? (
        <StateNotice tone="warning" title="Wallet activity is bounded" className="mt-5">
          {data.discovery.warning}
        </StateNotice>
      ) : null}

      {error ? (
        <StateNotice tone="error" title="Wallet activity could not be loaded" className="mt-5">
          {error}
        </StateNotice>
      ) : null}

      {isConnected && isLoading ? (
        <StateNotice tone="loading" title="Loading wallet activity" className="mt-5">
          Reading bounded wallet-related events and direct contract values.
        </StateNotice>
      ) : null}

      {data ? (
        <>
          {activityWarnings.length > 0 ? (
            <StateNotice tone="warning" title="Activity warnings" className="mt-5">
              <ul className="list-disc space-y-1 pl-5">
                {activityWarnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </StateNotice>
          ) : null}
          {!data.activity.hasActivity ? (
            <EmptyState className="mt-5">
              No activity found for this wallet in the currently scanned auctions. Create an auction with a test ERC-721 NFT or place a bid, then refresh this panel.
            </EmptyState>
          ) : (
            <div className="mt-5 grid gap-5">
              <WalletActionQueueSection
                title="Action required"
                description="Immediate auction-specific actions and distinct global wallet credits, ordered by priority."
                items={data.activity.actionQueue.auctionActions}
                globalActions={data.activity.actionQueue.globalActions}
                emptyTitle="No immediate action"
                emptyMessage="Related activity exists, but no claim, withdrawal, or finalization is currently available."
              />
              <WalletActionQueueSection
                title="Watching"
                description="Active or incomplete wallet-related auctions with no immediate required action."
                items={data.activity.actionQueue.watching}
                emptyTitle="Nothing to watch"
                emptyMessage="No related active or partial auction is currently waiting for a state change."
              />
            </div>
          )}

          <section className="activity-record mt-5" aria-labelledby="activity-record-title">
            <div>
              <p className="premium-eyebrow">Auction record</p>
              <h3 id="activity-record-title" className="font-editorial mt-1 text-xl text-white">Position summary</h3>
            </div>
            <dl className="activity-record-grid mt-3">
              {cards.map((card) => (
                <div key={card.label}>
                  <dt>{card.label}</dt>
                  <dd>{card.value}</dd>
                  {card.detail ? <span>{card.detail}</span> : null}
                </div>
              ))}
            </dl>
          </section>

          {data.activity.hasActivity ? <WalletActionQueueSection
            title="History"
            description="Finalized wallet-related auctions with no remaining auction-specific action currently known."
            items={data.activity.actionQueue.history}
            emptyTitle="No settled history"
            emptyMessage="No completed wallet-related auction is present in the bounded read model."
            initialLimit={5}
          /> : null}

          <TechnicalDisclosure
            summary="Wallet and discovery details"
            description="Technical context for this bounded read-only activity view."
            className="mt-5"
          >
            <div className="grid gap-3 text-sm text-slate-300 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-md bg-slate-950 px-4 py-3">
                <div className="text-xs text-slate-500">Connected wallet</div>
                <div className="mt-1 font-mono text-cyan-200">{shortenAddress(address)}</div>
              </div>
              <div className="rounded-md bg-slate-950 px-4 py-3">
                <div className="text-xs text-slate-500">Target chain</div>
                <div className="mt-1 font-mono text-cyan-200">{targetChainLabel}</div>
              </div>
              <div className="rounded-md bg-slate-950 px-4 py-3">
                <div className="text-xs text-slate-500">Discovery</div>
                <div className="mt-1 font-mono text-cyan-200">{discoveryLabels[data.discovery.strategy]}</div>
              </div>
              <div className="rounded-md bg-slate-950 px-4 py-3">
                <div className="text-xs text-slate-500">Auction IDs scanned</div>
                <div className="mt-1 font-mono text-cyan-200">
                  {data.discovery.returnedIds} / {data.discovery.limit ?? WALLET_ACTIVITY_LIMIT}
                </div>
              </div>
            </div>
            <p className="mt-3 text-xs leading-5 text-slate-400">
              This view uses bounded on-chain event reads and direct contract reads. It is not a production indexer yet.
            </p>
          </TechnicalDisclosure>


        </>
      ) : null}
    </section>
  );
}
