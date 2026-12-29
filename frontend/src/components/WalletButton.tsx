"use client";

import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { useAccount, useConnect, useDisconnect, useConfig, type Connector } from "wagmi";
import { shortenAddress } from "@/lib/format";
import { targetChainLabel, targetChainName } from "@/lib/chains";
import {
  providerErrorCode,
  switchToTargetChain,
  walletNetworkErrorMessage
} from "@/lib/walletNetwork";

import { getConnectedWalletProvider } from "@/lib/walletProvider";
import { useActiveWalletChain } from "@/lib/useActiveWalletChain";

function walletName(connector: Connector) {
  return connector.id === "injected" ? "Browser wallet" : connector.name.trim() || "Browser wallet";
}

export function WalletButton({ presentation = "default" }: { presentation?: "default" | "masthead" } = {}) {
  const instanceId = useId();
  const unavailableId = `${instanceId}-wallet-connect-unavailable`;
  const readOnlyId = `${instanceId}-wallet-connect-read-only-note`;
  const { address, isConnected, connector } = useAccount();
  const { connectors, connect, isPending, error, reset } = useConnect();

  const [available, setAvailable] = useState<readonly Connector[]>([]);
  const [discovering, setDiscovering] = useState(true);
  const [selectedUid, setSelectedUid] = useState("");

  useEffect(() => {
    let active = true;
    setDiscovering(true);
    Promise.all(connectors.filter((item) => item.type === "injected").map(async (item) => {
      try {
        const provider = await item.getProvider();
        return provider && typeof (provider as { request?: unknown }).request === "function" ? item : null;
      } catch { return null; }
    })).then((items) => {
      if (!active) return;
      const detected = items.filter((item): item is Connector => item !== null);
      // EIP-6963 names the actual wallets. The legacy global alias adds ambiguity.
      setAvailable(detected.some((item) => item.id !== "injected")
        ? detected.filter((item) => item.id !== "injected") : detected);
      setDiscovering(false);
    });
    return () => { active = false; };
  }, [connectors]);

  const selected = available.length === 1 ? available[0] : available.find((item) => item.uid === selectedUid);
  const connectionError = error ? providerErrorCode(error) === 4001
    ? "Wallet connection was rejected. Try again when you are ready."
    : providerErrorCode(error) === -32002
      ? "A wallet request is already pending. Open your wallet to continue."
      : "Unable to connect this wallet. Open or unlock it and try again." : null;
  const connectUnavailableMessage = discovering
    ? "Checking for browser wallets..."
    : available.length === 0
    ? "No compatible browser wallet was detected. You can continue browsing read-only."
    : isPending
      ? "Waiting for the wallet connection request."
      : connectionError;

  if (!isConnected) {
    return (
      <div className={`wallet-connect-control flex w-full flex-col gap-2 sm:w-auto sm:items-end ${presentation === "masthead" ? "wallet-masthead-control" : ""}`}>
        {available.length > 1 ? (
          <label className="wallet-choice flex w-full flex-col gap-1 text-xs text-slate-300 sm:w-auto">
            <span className={presentation === "masthead" ? "sr-only" : undefined}>Choose your wallet</span>
            <select
              value={available.some((item) => item.uid === selectedUid) ? selectedUid : ""}
              disabled={isPending || discovering}
              onChange={(event) => { setSelectedUid(event.target.value); reset(); }}
              className="min-h-10 max-w-full rounded-md border border-slate-700 bg-slate-900 px-3 text-sm text-slate-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400"
            >
              <option value="">Select a wallet</option>
              {available.map((item, index) => (
                <option key={item.uid} value={item.uid}>
                  {walletName(item)}{available.filter((other) => walletName(other) === walletName(item)).length > 1 ? ` (${index + 1})` : ""}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button
          type="button"
          disabled={!selected || isPending || discovering}
          aria-label={presentation === "masthead" && available.length > 1 && !isPending
            ? selected ? `Connect ${walletName(selected)}` : "Connect wallet"
            : undefined}
          aria-describedby={[
            connectUnavailableMessage && connectUnavailableMessage !== connectionError && connectUnavailableMessage !== "Waiting for the wallet connection request." ? unavailableId : null,
            isPending ? `${instanceId}-wallet-pending` : null,
            connectionError ? `${instanceId}-wallet-error` : null,
            !connectUnavailableMessage && !isPending && !connectionError ? readOnlyId : null
          ].filter(Boolean).join(" ")}
          onClick={() => selected && connect({ connector: selected })}
          className="wallet-connect-action inline-flex min-h-10 w-full items-center justify-center rounded-md bg-cyan-400 px-4 text-sm font-semibold text-slate-950 transition hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-60 sm:w-auto"
        >
          {isPending ? "Connecting..." : presentation === "masthead" && available.length > 1 ? "Connect" : selected ? `Connect ${walletName(selected)}` : "Connect wallet"}
        </button>
        {connectUnavailableMessage && connectUnavailableMessage !== connectionError && connectUnavailableMessage !== "Waiting for the wallet connection request." && !(presentation === "masthead" && !discovering && available.length === 0 && !isPending && !connectionError) ? (
          <p role="status" id={unavailableId} className="wallet-connect-status max-w-sm text-xs text-amber-100">
            {connectUnavailableMessage}
          </p>
        ) : null}
        {isPending ? (
          <p role="status" id={`${instanceId}-wallet-pending`} className="wallet-connect-status max-w-sm text-xs text-amber-100">
            Waiting for the wallet connection request.
          </p>
        ) : null}
        {connectionError ? (
          <p role="status" id={`${instanceId}-wallet-error`} className="wallet-connect-status max-w-sm text-xs text-amber-100">
            {connectionError}
          </p>
        ) : null}
        {presentation === "masthead" ? (
          <details className="wallet-help">
            <summary>
              {!discovering && available.length === 0 && !isPending && !connectionError ? "Wallet unavailable" : "Wallet help"}
              <span aria-hidden="true">+</span>
            </summary>
            {!discovering && available.length === 0 && !isPending && !connectionError ? (
              <p role="status" id={unavailableId} className="mt-2 text-xs text-amber-100">{connectUnavailableMessage}</p>
            ) : null}
            <p id={readOnlyId} className="mt-2 text-xs text-slate-400">
              Wallet connection is optional for the read-only deployment view.
            </p>
          </details>
        ) : (
          <p id={readOnlyId} className="max-w-sm text-xs text-slate-400">
            Wallet connection is optional for the read-only deployment view.
          </p>
        )}
      </div>
    );
  }

  return <ConnectedWallet key={`${connector?.uid}:${address?.toLowerCase()}`}
    connector={connector} address={address} presentation={presentation} />;
}

function ConnectedWallet({ connector, address, presentation }: {
  connector?: Connector; address?: Address; presentation: "default" | "masthead";
}) {
  const config = useConfig();
  const walletChain = useActiveWalletChain(connector, address, true);
  const { disconnect } = useDisconnect();
  const [isSwitchingChain, setIsSwitchingChain] = useState(false);
  const [networkMessage, setNetworkMessage] = useState<string | null>(null);
  const isWrongNetwork = walletChain.status === "wrong";
  const switchButtonLabel = targetChainName ? `Switch to ${targetChainName}` : "Switch to target chain";
  const active = useRef(true);

  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    if (!isWrongNetwork) setNetworkMessage(null);
  }, [isWrongNetwork]);

  async function handleSwitchNetwork() {
    try {
      setIsSwitchingChain(true);
      setNetworkMessage(null);

      const provider = await getConnectedWalletProvider(config, connector, address);
      await switchToTargetChain({
        // Check each dispatch, including a delayed 4902 fallback after reconnection.
        get request() {
          if (!active.current) throw new Error("Wallet session ended.");
          return provider.request;
        }
      });
      if (!active.current) return;
      const verified = await walletChain.refresh();
      setNetworkMessage(verified.status === "target"
        ? `Wallet network verified on ${targetChainLabel}.`
        : `Switch request sent. Confirm ${targetChainLabel} in your wallet if prompted.`);
    } catch (caught) {
      setNetworkMessage(walletNetworkErrorMessage(caught));
    } finally {
      setIsSwitchingChain(false);
    }
  }

  return (
    <div className={`wallet-connected-control flex w-full min-w-0 flex-col gap-2 sm:w-auto sm:items-end ${presentation === "masthead" ? "wallet-masthead-control" : ""}`}>
      <div className="wallet-identity-actions flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="wallet-identity rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-200">
          <span className="mr-2 text-slate-400">{connector ? walletName(connector) : "Connected wallet"}</span>
          <span className="break-all font-mono" title={address}>{shortenAddress(address)}</span>
        </div>

        <button
          type="button"
          onClick={() => disconnect()}
          className="wallet-disconnect inline-flex min-h-10 items-center justify-center rounded-md border border-slate-700 px-4 text-sm font-semibold text-slate-100 transition hover:border-slate-500"
        >
          Disconnect
        </button>
      </div>

      {isWrongNetwork ? (
        <div className="max-w-md rounded-md border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
          <p>
            Wrong network. Wallet connected, but not on the target chain ({targetChainLabel}). Read-only deployment view remains
            available.
          </p>

          <button
            type="button"
            disabled={isSwitchingChain}
            onClick={handleSwitchNetwork}
            className="mt-3 inline-flex min-h-9 items-center justify-center rounded-md bg-amber-300 px-3 text-xs font-semibold text-slate-950 transition hover:bg-amber-200 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSwitchingChain ? "Switching..." : switchButtonLabel}
          </button>

          {networkMessage ? <p role="status" aria-live="polite" className="mt-2 text-amber-50">{networkMessage}</p> : null}
        </div>
      ) : walletChain.status === "target" ? (
        <p className="wallet-network-verified max-w-sm rounded-md border border-cyan-500/40 bg-cyan-500/10 px-3 py-2 text-xs text-cyan-100">
          Wallet connected on {targetChainLabel}.
        </p>
      ) : (
        <p role="status" className="max-w-sm rounded-md border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs text-amber-100">
          {walletChain.status === "checking"
            ? "Checking the connected wallet network..."
            : "Unable to verify the connected wallet network. Unlock or reconnect your wallet, then try again."}
        </p>
      )}
    </div>
  );
}
