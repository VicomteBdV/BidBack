// @vitest-environment node
import { expect, it, vi } from "vitest";
import {
  createPublicClient, custom, decodeFunctionData, encodeFunctionResult, toHex,
  type Hex
} from "viem";
import { auctionHouseAbi as house } from "@/contracts/auctionHouseAbi";
import { escrowVaultAbi as escrow } from "@/contracts/escrowVaultAbi";
import { distributionVaultAbi as distribution } from "@/contracts/distributionVaultAbi";
import type { WalletActivityApiResponse } from "@/lib/walletActivity";

const endpoint = "https://sepolia.base.org";
const live = process.env.BIDBACK_VERIFY_SEPOLIA === "1";
const abi = [...house, ...escrow, ...distribution] as const;
const seller = "0x0000000000000000000000000000000000000001";
const winner = "0x0000000000000000000000000000000000000002";
const loser = "0x0000000000000000000000000000000000000003";

class VerificationError extends Error {}

function check(ok: unknown, label: string): asserts ok {
  if (!ok) throw new VerificationError(label);
}

// Exercise the same ABI encoding, route and comparisons in normal CI without network access.
function fixture(method: string, params: any[]) {
  if (method === "eth_chainId") return toHex(84532);
  if (method === "eth_getBlockByNumber") return {
    number: "0x400", timestamp: "0x70000000", hash: "0x" + "12".repeat(32), transactions: []
  };
  if (method === "eth_getLogs") return [];
  const { functionName, args } = decodeFunctionData({ abi, data: params[0].data });
  const second = args?.[0] === 2n;
  const losing = second && args?.[1] === loser;
  const results: Record<string, unknown> = {
    nextAuctionId: 3n, getParticipants: [winner, loser], getAuctionFeeRecipient: seller,
    getAuction: { seller, nft: seller, tokenId: 1n, startPrice: 1n, startTime: 1n,
      initialEndTime: 2n, endTime: 2n, extensionsUsed: 0, state: 2, highestBidder: winner,
      highestBid: 5n, participantCount: 2n, bidCount: 2n, nftClaimed: true },
    capOf: losing ? 4n : 0n, refundableAmount: losing ? 4n : 0n, refundClaimed: false,
    entitlementOf: losing ? 1n : 0n, claimed: false,
    sellerCredits: args?.[0] === seller ? 5n : 0n, protocolFeeCredits: 0n
  };
  check(Object.hasOwn(results, functionName), "Unexpected fixture call");
  return encodeFunctionResult({ abi, functionName, result: results[functionName] } as Parameters<typeof encodeFunctionResult>[0]);
}

it(live ? "checks live Base Sepolia wallet activity" : "checks wallet verification offline", async () => {
  vi.stubEnv("BIDBACK_CHAIN_ID", "84532");
  vi.stubEnv("BIDBACK_RPC_URL", endpoint);
  const reader = await import("@/lib/server/auctionReader");
  const { GET } = await import("./route");
  const deployment = await reader.readTargetDeployment();
  check(deployment.chainId === 84532, "Wrong manifest");
  const { auctionHouse, escrowVault, distributionVault } = deployment.contracts;
  const targets = [auctionHouse, escrowVault, distributionVault].map(a => a.toLowerCase());
  let calls = 0, logs = 0, failures = 0, active = 0, peak = 0;
  let height: Hex | undefined;
  let nextStart = 0;
  const client = createPublicClient({ chain: reader.targetServerChain, transport: custom({
    async request({ method, params = [] }: { method: string; params?: any[] }) {
      const id = ++calls;
      peak = Math.max(peak, ++active);
      try {
        check(id <= 150 && active <= 10, "RPC budget exceeded");
        if (method === "eth_call") {
          check(height && params[1] === height && targets.includes(params[0].to.toLowerCase()), "Unpinned call");
        } else if (method === "eth_getLogs") {
          logs++;
          const q = params[0];
          check(height && q.toBlock === height && BigInt(height) - BigInt(q.fromBlock) === 199n &&
            q.address.toLowerCase() === targets[0], "Invalid log window");
        } else if (method === "eth_getBlockByNumber") {
          check(params[0] === (height ?? "latest") && params[1] === false, "Unexpected block");
        } else check(method === "eth_chainId", "Forbidden RPC method");
        if (!live) return fixture(method, params);
        const start = Math.max(Date.now(), nextStart);
        nextStart = start + 250;
        await new Promise(resolve => setTimeout(resolve, start - Date.now()));
        const response = await fetch(endpoint, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        });
        check(response.ok, "RPC HTTP " + response.status);
        const data = await response.json();
        check(data.id === id && !data.error && data.result != null, "RPC failure: " + method);
        return data.result;
      } catch (error) {
        failures++;
        if (error instanceof VerificationError) console.error(error.message);
        throw new Error("Read failed: " + method);
      } finally { active--; }
    }
  }, { retryCount: 0 }) });
  try {
    check(await client.getChainId() === 84532, "Wrong network");
    const block = await client.getBlock({ blockTag: "latest" });
    check(block.number > 199n && block.hash && (!live ||
      Math.abs(Date.now() / 1000 - Number(block.timestamp)) < 300), "Invalid or stale block");
    height = toHex(block.number);
    const blockNumber = block.number;
    const base = { address: auctionHouse, abi: house, blockNumber };
    const next = await client.readContract({ ...base, functionName: "nextAuctionId" });
    check(next >= 3n && next <= 4n, "Auction inventory outside verified budget (2-3 auctions)");
    const count = Number(next - 1n);
    const auctions = [];
    for (let id = 1n; id < next; id++) {
      auctions.push(await client.readContract({ ...base, functionName: "getAuction", args: [id] }));
    }
    const target = auctions[1];
    const participants = await client.readContract({ ...base, functionName: "getParticipants", args: [2n] });
    const other = participants.find(a => a !== target.highestBidder && a !== target.seller);
    check(target.state === 2 && participants.includes(target.highestBidder) && other &&
      target.seller !== target.highestBidder, "Missing historical roles");
    // All wallets share the captured header. Contract calls and event queries still hit the transport.
    vi.spyOn(reader, "createTargetPublicClient").mockReturnValue({
      ...client, getBlock: async () => block
    } as unknown as ReturnType<typeof reader.createTargetPublicClient>);
    for (const [role, wallet] of [["seller", target.seller], ["winner", target.highestBidder], ["bidder", other]] as const) {
      const before = calls, startLogs = logs;
      const response = await GET(new Request("https://example.invalid/api/wallet-activity?wallet=" + wallet));
      check(response.ok && !failures, "Wallet route or RPC failed");
      const body: WalletActivityApiResponse = await response.json();
      const { activity, discovery } = body;
      const queue = activity.actionQueue;
      const used = calls - before;
      check(body.chainId === 84532 && body.count === count && body.wallet === wallet &&
        body.auctionHouse.toLowerCase() === auctionHouse.toLowerCase(), "Wrong response scope");
      check(logs - startLogs >= 4 && logs - startLogs <= 5 && used === 3 + 7 * count + logs - startLogs,
        "Unexpected wallet RPC cost");
      check(discovery && discovery.returnedIds === count &&
        (discovery.strategy === "event-scoped" || discovery.warning) &&
        queue.partial === Boolean(discovery.warning) &&
        activity.warnings.length === Number(Boolean(discovery.warning)), "Unexpected coverage or warnings");
      const items = [...queue.auctionActions, ...queue.history, ...queue.watching];
      check(items.some(row => row.auctionId === "2" && row.roles.includes(role)), "Historical role missing");
      const vault = { address: escrowVault, abi: escrow, blockNumber };
      const rewards = { address: distributionVault, abi: distribution, blockNumber };
      const proceeds = await client.readContract({ ...vault, functionName: "sellerCredits", args: [wallet] });
      const fees = await client.readContract({ ...vault, functionName: "protocolFeeCredits", args: [wallet] });
      check(activity.sellerProceedsAvailable === String(proceeds) &&
        activity.protocolFeesAvailable === String(fees), "Global credit mismatch");
      let refunds = 0n, entitlements = 0n;
      for (let i = 0; i < count; i++) {
        const args = [BigInt(i + 1), wallet] as const;
        const amount = await client.readContract({ ...vault, functionName: "refundableAmount", args });
        const refunded = await client.readContract({ ...vault, functionName: "refundClaimed", args });
        const reward = await client.readContract({ ...rewards, functionName: "entitlementOf", args });
        const claimed = await client.readContract({ ...rewards, functionName: "claimed", args });
        if (auctions[i].state === 2) {
          if (!refunded) refunds += amount;
          if (!claimed) entitlements += reward;
        }
      }
      check(activity.totalRefundableAmount === String(refunds) &&
        activity.totalRewardEntitlement === String(entitlements), "Claim mismatch");
      console.info({ role, count, strategy: discovery.strategy, partial: queue.partial, routeCalls: used });
    }
    const end = await client.getBlock({ blockNumber });
    check(end.hash === block.hash && end.number === blockNumber && !failures, "Unstable snapshot");
    console.info({ live, block: String(blockNumber), hash: block.hash, calls, logs, peak });
    expect(active).toBe(0);
  } catch (error) {
    const reason = error instanceof VerificationError ? error.message : "RPC or decoding failure";
    throw new Error(reason + " at RPC " + calls + " (failures: " + failures + ")");
  }
}, 240000);
