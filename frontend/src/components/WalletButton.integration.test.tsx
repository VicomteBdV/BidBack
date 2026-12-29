import { EventEmitter } from "node:events";
import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { targetChainId, targetChainLabel } from "@/lib/chains";
import { buildWalletActivity } from "@/lib/walletActivity";
import { testAddresses } from "@/test/fixtures";
import { WalletActivityDashboard } from "./WalletActivityDashboard";
import { WalletButton } from "./WalletButton";

const target = `0x${targetChainId.toString(16)}`;
const wrong = target === "0x1" ? "0x2" : "0x1";

function injectedWallet(name: string, address: string, chainId: string) {
  let accounts: string[] = [];
  const unexpected: string[] = [];
  const permissions = vi.fn(async () => { throw Object.assign(new Error(), { code: 4200 }); });
  const request = vi.fn(async ({ method, params }: { method: string; params?: unknown }) => {
    switch (method) {
      case "eth_accounts": return accounts;
      case "eth_chainId": return chainId;
      case "wallet_requestPermissions": return permissions();
      case "eth_requestAccounts": return accounts = [address];
      case "wallet_revokePermissions": accounts = []; return null;
      case "wallet_switchEthereumChain":
        if (JSON.stringify(params) === JSON.stringify([{ chainId: target }])) {
          chainId = target;
          provider.emit("chainChanged", target);
          return null;
        }
    }
    unexpected.push(method);
    throw new Error("Unexpected offline wallet request");
  });
  const provider = Object.assign(new EventEmitter(), { request });
  const info = {
    uuid: crypto.randomUUID(), rdns: `test.${name.toLowerCase()}`, name, icon: "data:image/svg+xml,<svg/>"
  };
  return {
    provider, permissions, unexpected,
    announce: () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: { info, provider } })),
    changeAccount(next: string) {
      accounts = [next];
      provider.emit("accountsChanged", accounts);
    },
    prompts: () => request.mock.calls.map(([call]) => call.method)
      .filter((method) => !["eth_accounts", "eth_chainId"].includes(method))
  };
}

it("isolates two discovered wallets through rejection, retry, network switch, account change and reconnect", async () => {
  const { seller, primaryBidder, secondBidder } = testAddresses;
  const a = injectedWallet("Alpha", seller, target);
  const b = injectedWallet("Bravo", primaryBidder, wrong);
  const activity = vi.fn(async (url: string) => {
    const wallet = [primaryBidder, secondBidder, seller].find((address) =>
      url === `/api/wallet-activity?wallet=${address}&limit=100`);
    if (!wallet) throw new Error("Unexpected request, network disabled");
    return Response.json({
      wallet, chainId: targetChainId, auctionHouse: testAddresses.auctionHouse, count: 0,
      discovery: { strategy: "event-scoped", limit: 100, requestedLimit: 100, returnedIds: 0 },
      activity: buildWalletActivity([], wallet, 2500, {
        globalCredits: wallet === seller ? { sellerCredit: "1000000000000000000" } : {}
      })
    });
  });
  vi.stubGlobal("fetch", activity);
  vi.stubGlobal("ethereum", a.provider);
  vi.stubGlobal("React", React); // Next supplies the JSX runtime for Web3Provider.
  const { Web3Provider } = await import("@/providers/Web3Provider");
  a.announce();
  b.announce();
  render(<Web3Provider><WalletButton /><WalletActivityDashboard /></Web3Provider>);

  function choose(name: string) {
    const option = screen.getByRole("option", { name }) as HTMLOptionElement;
    fireEvent.change(screen.getByRole("combobox"), { target: { value: option.value } });
    fireEvent.click(screen.getByRole("button", { name: `Connect ${name}` }));
  }

  await screen.findByRole("option", { name: "Bravo" });
  expect(screen.queryByRole("option", { name: "Browser wallet" })).toBeNull();
  expect(screen.getByRole("button", { name: "Connect wallet" })).toBeDisabled();
  expect(a.prompts()).toEqual([]);
  expect(b.prompts()).toEqual([]);
  b.permissions.mockRejectedValueOnce(Object.assign(new Error("provider details"), { code: 4001 }));
  choose("Bravo");
  expect(await screen.findByText(/Wallet connection was rejected/)).toBeVisible();
  expect(screen.queryByText(/provider details/)).toBeNull();
  expect(activity).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Connect Bravo" }));
  expect(await screen.findByTitle(primaryBidder)).toBeVisible();
  expect(await screen.findByText(/No activity found/)).toBeVisible();
  expect(screen.getByText("Wallet is on a different network")).toBeVisible();
  fireEvent.click(await screen.findByRole("button", { name: /^Switch to / }));
  const verified = `Wallet connected on ${targetChainLabel}.`;
  expect(await screen.findByText(verified)).toBeVisible();
  await act(async () => b.changeAccount(secondBidder));
  expect(await screen.findByTitle(secondBidder)).toBeVisible();
  expect(screen.queryByTitle(primaryBidder)).toBeNull();
  expect(await screen.findByText(/No activity found/)).toBeVisible();
  expect(screen.queryByText("Withdraw proceeds")).toBeNull();
  expect(screen.queryByText("Wallet is on a different network")).toBeNull();
  expect(await screen.findByText(verified)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled());
  expect(screen.queryByTitle(secondBidder)).toBeNull();
  expect(a.prompts()).toEqual([]);
  expect(b.prompts()).toEqual(["wallet_requestPermissions", "wallet_requestPermissions",
    "eth_requestAccounts", "wallet_switchEthereumChain", "wallet_revokePermissions"]);

  choose("Alpha");
  expect(await screen.findByTitle(seller)).toBeVisible();
  expect(await screen.findByText(verified)).toBeVisible();
  expect(await screen.findByText("Withdraw proceeds")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await screen.findByRole("combobox");
  expect(screen.queryByText("Withdraw proceeds")).toBeNull();
  expect(a.prompts()).toEqual(["wallet_requestPermissions", "eth_requestAccounts", "wallet_revokePermissions"]);
  expect([...a.unexpected, ...b.unexpected]).toEqual([]);
  expect(activity.mock.calls.map(([url]) => url)).toEqual([primaryBidder, secondBidder, seller].map(
    (wallet) => `/api/wallet-activity?wallet=${wallet}&limit=100`
  ));
}, 15000);
