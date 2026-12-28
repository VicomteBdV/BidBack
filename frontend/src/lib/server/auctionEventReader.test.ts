import type { PublicClient } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  discoverCreatedAuctionIds,
  discoverWalletActivityAuctionIds,
  normalizeWalletActivityEventLimit
} from "@/lib/server/auctionEventReader";
import { localDeploymentFixture, testAddresses } from "@/test/fixtures";

type MockEventRequest = {
  eventName: string;
  args?: Record<string, unknown>;
};

type MockEventLog = {
  args: {
    auctionId: bigint;
  };
  blockNumber: bigint;
  logIndex: number;
};

function eventLog(auctionId: bigint, blockNumber: bigint, logIndex = 0): MockEventLog {
  return {
    args: {
      auctionId
    },
    blockNumber,
    logIndex
  };
}

function mockClient(handler: (request: MockEventRequest) => MockEventLog[] | Promise<MockEventLog[]>): PublicClient {
  return {
    getContractEvents: vi.fn(async (request: MockEventRequest) => handler(request))
  } as unknown as PublicClient;
}

describe("auctionEventReader", () => {
  describe("Base Sepolia wallet activity", () => {
    const options = {
      deployment: { ...localDeploymentFixture, chainId: 84532 },
      wallet: testAddresses.primaryBidder, nextAuctionId: 8n, limit: 3, requestedLimit: 3, head: 1000n
    };

    it("drains outstanding event reads before fallback on RPC failure", async () => {
      let completed = 0;
      const client = mockClient(async ({ eventName }) => {
        if (eventName === "BidPlaced") throw new Error("RPC unavailable");
        await new Promise(resolve => setTimeout(resolve, 5));
        completed++;
        return [];
      });
      const result = await discoverWalletActivityAuctionIds({ ...options, client });
      expect(completed).toBe(3);
      expect(result.ids).toEqual([7n, 6n, 5n]);
      expect(result.discovery.strategy).toBe("bounded-fallback");
    });

    it.each([undefined, -1n])("requires a reference block before any RPC read (%s)", async head => {
      const client = mockClient(() => []);
      await expect(discoverWalletActivityAuctionIds({ ...options, client, head })).rejects.toThrow("Missing wallet activity block");
      await expect(discoverCreatedAuctionIds({ ...options, client, head })).rejects.toThrow("Missing wallet activity block");
      expect(client.getContractEvents).not.toHaveBeenCalled();
    });

    it.each([[0n, 0n], [199n, 0n], [200n, 1n], [1000n, 801n]])(
      "anchors both event scopes to the same inclusive window at %s", async (head, fromBlock) => {
        const client = mockClient(({ args }) => args ? [] : [eventLog(7n, head), eventLog(6n, fromBlock)]);
        const result = await discoverWalletActivityAuctionIds({ ...options, head, client, limit: 2 });
        expect(client.getContractEvents).toHaveBeenCalledTimes(5);
        for (const [request] of vi.mocked(client.getContractEvents).mock.calls) {
          expect(request).toMatchObject({ address: options.deployment.contracts.auctionHouse, fromBlock, toBlock: head });
        }
        expect(result.ids).toEqual([7n, 6n]);
        expect(result.discovery.strategy).toBe("general-event-window");
      }
    );

    it("keeps older matching IDs ahead of unique recent IDs within budget", async () => {
      const client = mockClient(({ eventName }) => eventName === "BidPlaced"
        ? [eventLog(1n, 1000n), eventLog(7n, 900n), eventLog(1n, 801n)] : []);
      const result = await discoverWalletActivityAuctionIds({ ...options, client });
      expect(result.ids).toEqual([1n, 7n, 6n]);
      expect(result.discovery).toMatchObject({ strategy: "bounded-fallback", returnedIds: 3, limit: 3 });
      expect(result.discovery.warning).toContain("Older activity may be missing");
      expect(client.getContractEvents).toHaveBeenCalledTimes(4);
    });

    it.each([[7n], [7n, 5n, 4n]])("repairs sparse creation windows beginning at %s", async (...ids) => {
      const client = mockClient(({ args }) => args ? [] : ids.map(id => eventLog(id, 900n + id)));
      const result = await discoverWalletActivityAuctionIds({ ...options, client });
      expect(result.ids).toEqual([7n, 6n, 5n]);
      expect(result.discovery.strategy).toBe("bounded-fallback");
      expect(result.discovery.warning).toContain("incomplete");
      expect(client.getContractEvents).toHaveBeenCalledTimes(5);
    });

    it.each([
      { removed: true }, { address: testAddresses.seller }, { blockNumber: 800n }, { blockNumber: 1001n },
      { logIndex: -1 }, { logIndex: 1.5 }, { args: { auctionId: 0n } }, { args: { auctionId: 8n } }
    ])("rejects invalid window metadata and falls back without more event calls %#", async change => {
      const client = mockClient(({ eventName }) => eventName === "BidPlaced" ? [{ ...eventLog(1n, 900n), ...change }] : []);
      const result = await discoverWalletActivityAuctionIds({ ...options, client });
      expect(result.ids).toEqual([7n, 6n, 5n]);
      expect(result.discovery.warning).toContain("event scan failed");
      expect(client.getContractEvents).toHaveBeenCalledTimes(4);
    });
  });

  it("normalizes wallet activity limits", () => {
    expect(normalizeWalletActivityEventLimit(undefined)).toBe(100);
    expect(normalizeWalletActivityEventLimit("10")).toBe(10);
    expect(normalizeWalletActivityEventLimit("9999")).toBe(500);
    expect(normalizeWalletActivityEventLimit("nope")).toBe(100);
  });

  it("discovers created auction IDs newest-first from AuctionCreated", async () => {
    const client = mockClient(() => [eventLog(1n, 10n), eventLog(2n, 12n), eventLog(1n, 11n)]);

    const ids = await discoverCreatedAuctionIds({
      client,
      deployment: localDeploymentFixture,
      nextAuctionId: 4n,
      limit: 10
    });

    expect(ids.map((id) => id.toString())).toEqual(["2", "1"]);
  });

  it("uses wallet-scoped AuctionHouse events when available", async () => {
    const client = mockClient(({ eventName, args }) => {
      if (eventName === "AuctionCreated" && args?.seller === testAddresses.primaryBidder) {
        return [eventLog(5n, 50n)];
      }

      if (eventName === "BidPlaced" && args?.bidder === testAddresses.primaryBidder) {
        return [eventLog(3n, 30n), eventLog(5n, 55n)];
      }

      return [];
    });

    const result = await discoverWalletActivityAuctionIds({
      client,
      deployment: localDeploymentFixture,
      nextAuctionId: 8n,
      wallet: testAddresses.primaryBidder,
      limit: 10,
      requestedLimit: 10
    });

    expect(result.discovery.strategy).toBe("event-scoped");
    expect(result.ids.map((id) => id.toString())).toEqual(["5", "3"]);
  });

  it("uses a general AuctionCreated window when no wallet-scoped events exist", async () => {
    const client = mockClient(({ eventName, args }) => {
      if (eventName === "AuctionCreated" && !args) {
        return [eventLog(4n, 40n), eventLog(2n, 20n)];
      }

      return [];
    });

    const result = await discoverWalletActivityAuctionIds({
      client,
      deployment: localDeploymentFixture,
      nextAuctionId: 6n,
      wallet: testAddresses.feeRecipient,
      limit: 10,
      requestedLimit: 10
    });

    expect(result.discovery.strategy).toBe("general-event-window");
    expect(result.discovery.warning).toMatch(/No wallet-scoped AuctionHouse events/);
    expect(result.ids.map((id) => id.toString())).toEqual(["4", "2"]);
  });

  it("falls back to a bounded nextAuctionId window when event reads fail", async () => {
    const client = mockClient(() => {
      throw new Error("RPC event failure");
    });

    const result = await discoverWalletActivityAuctionIds({
      client,
      deployment: localDeploymentFixture,
      nextAuctionId: 6n,
      wallet: testAddresses.primaryBidder,
      limit: 2,
      requestedLimit: 2
    });

    expect(result.discovery.strategy).toBe("bounded-fallback");
    expect(result.discovery.warning).toBe("Wallet activity event scan failed; used bounded nextAuctionId fallback. Results are limited to 2 newest auction IDs out of 5 known auctions.");
    expect(result.discovery.warning).not.toContain("RPC event failure");
    expect(result.ids.map((id) => id.toString())).toEqual(["5", "4"]);
  });

  it("applies the discovery limit to wallet-scoped results", async () => {
    const client = mockClient(({ eventName, args }) => {
      if (eventName === "BidPlaced" && args?.bidder === testAddresses.primaryBidder) {
        return [eventLog(1n, 10n), eventLog(2n, 20n), eventLog(3n, 30n)];
      }

      return [];
    });

    const result = await discoverWalletActivityAuctionIds({
      client,
      deployment: localDeploymentFixture,
      nextAuctionId: 5n,
      wallet: testAddresses.primaryBidder,
      limit: 2,
      requestedLimit: 2
    });

    expect(result.discovery.strategy).toBe("event-scoped");
    expect(result.discovery.warning).toMatch(/limited to 2/);
    expect(result.ids.map((id) => id.toString())).toEqual(["3", "2"]);
  });
});
