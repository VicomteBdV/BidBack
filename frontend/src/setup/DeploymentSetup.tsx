"use client";

import React, { useEffect, useRef, useState } from "react";
import { useAccount, useConfig } from "wagmi";
import { getAccount } from "wagmi/actions";
import { formatEther, formatGwei, type EIP1193Provider } from "viem";
import { WalletButton } from "@/components/WalletButton";
import { getConnectedWalletProvider } from "@/lib/walletProvider";
import { useActiveWalletChain } from "@/lib/useActiveWalletChain";
import { type UnsignedDeploymentIntent } from "@/lib/testnetDeploymentPlan";
import { approvalScope, assertCurrentJournal, beginAttempt, browserJournalLock, confirmedHashes, importJournal, journalKey, loadJournal,
  operationCount, parseSetupFragment, pendingAttempt, type DeploymentJournal, type SetupConfig } from "./deploymentSession";
import { checkWalletReads, createSetupReadRpc, initializeDeployment, quoteExecutionFee, requestDeploymentTransaction, verifyDeployment,
  type DeploymentServices, type ExecutionQuote, type SetupRpc } from "./deploymentDispatch";

type ReviewedWallet = { uid: string; provider: EIP1193Provider };
type Review = {
  journal: DeploymentJournal;
  next: UnsignedDeploymentIntent | null;
  quote: ExecutionQuote | null;
  relay: boolean;
  auctionHouse?: string | null;
  wallet?: ReviewedWallet;
};

function Roles({ config }: { config: SetupConfig }) {
  const { roles } = config;
  const rows = config.version === 2 ? [
    ["Deployer & temporary owner", roles.deployer], ["Fee recipient", roles.feeRecipient],
    ["Seller", config.roles.seller], ["Bidder A", config.roles.bidderA], ["Bidder B", config.roles.bidderB],
    ["Approved source commit", config.sourceCommit]
  ] : [["Deployer", roles.deployer], ["Administrator", roles.finalOwner], ["Test commissions", roles.feeRecipient]];
  return <>
    <p>{config.version === 2
      ? "Only the deployer signs here. Compare all five addresses and the source commit with your approved records before connecting."
      : "The same address deploys the contracts, administers them and receives test commissions."}</p>
    <dl className="setup-roles">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
  </>;
}

function Operation({ config, next, quote, auctionHouse }: {
  config: SetupConfig; next: UnsignedDeploymentIntent; quote: ExecutionQuote; auctionHouse?: string | null;
}) {
  const action = next.kind === "create" ? "Create" : next.kind === "link" ? "Link" :
    next.kind === "mint" ? "Mint test token #1 on" : "Confirm ownership of";
  return <>
    <p className="setup-eyebrow">Next / {next.index + 1} of {operationCount(config)}</p>
    <h3>{action} {next.module}</h3>
    <dl>
      <div><dt>Network</dt><dd>Base Sepolia (84532)</dd></div>
      <div><dt>Sender</dt><dd>{next.account}</dd></div>
      <div><dt>Destination</dt><dd>{next.to ?? "New contract creation"}</dd></div>
      {next.kind === "link" && auctionHouse && <div><dt>AuctionHouse to link</dt><dd>{auctionHouse}</dd></div>}
      {next.kind === "ownership" && <div><dt>Owner after confirmation</dt><dd>{config.roles.finalOwner}</dd></div>}
      {next.kind === "create" && next.module === "AuctionHouse" && <div><dt>Fee recipient</dt><dd>{config.roles.feeRecipient}</dd></div>}
      {config.version === 2 && next.kind === "mint" && <div><dt>Token recipient / Seller</dt><dd>{config.roles.seller}</dd></div>}
      <div><dt>Transaction value</dt><dd>0 test ETH</dd></div>
      <div><dt>Account nonce</dt><dd>{next.nonce}</dd></div>
      <div><dt>Estimated execution fee ceiling</dt><dd>{formatEther(quote.maxExecutionFeeWei)} test ETH</dd></div>
    </dl>
    <details className="setup-fees">
      <summary>Gas and fee details</summary>
      <dl>
        <div><dt>Gas limit</dt><dd>{quote.gas.toString()}</dd></div>
        <div><dt>Maximum fee per gas</dt><dd>{formatGwei(quote.maxFeePerGas)} gwei</dd></div>
        <div><dt>Priority fee per gas</dt><dd>{formatGwei(quote.maxPriorityFeePerGas)} gwei</dd></div>
      </dl>
    </details>
    <p className="setup-small">This estimate excludes Base data charges. Check the full fee in your wallet.
      {config.version === 2 && " Keep twice the total network fee available."} Stop if fees increase or any details change.
      Approve only one direct type-2 transaction. Reject batches, relays, upgrades, delegations and security warnings.</p>
  </>;
}

export function DeploymentSetup() {
  const account = useAccount(), wagmi = useConfig();
  const chain = useActiveWalletChain(account.connector, account.address, account.isConnected);
  const [config, setConfig] = useState<SetupConfig | null>(null), [topLevel, setTopLevel] = useState(false);
  const [accepted, setAccepted] = useState(false), [journal, setJournal] = useState<DeploymentJournal | null>(null);
  const [review, setReview] = useState<Review | null>(null), [authorized, setAuthorized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Open the private setup link supplied in your Codex conversation."), [problem, setProblem] = useState(false);
  const [recovery, setRecovery] = useState("");
  const [returned, setReturned] = useState<{ index: number; hash: string } | null>(null);
  const [viewValid, setViewValid] = useState(false);
  const working = useRef(false), rpc = useRef<SetupRpc | null>(null);
  const generation = useRef(0), activeView = useRef({ generation: 0, fragment: "" });
  const reviewEpoch = useRef(0);
  if (!rpc.current) rpc.current = createSetupReadRpc();

  function clearReview() {
    ++reviewEpoch.current;
    setReview(null);
    setAuthorized(false);
  }

  useEffect(() => {
    // Wallet controls are absent on the server and first render, including inside an iframe.
    if (window.top !== window.self) { setMessage("Open setup directly in its own browser tab. Wallet actions are unavailable inside a frame."); setProblem(true); return; }
    setTopLevel(true);
    function readConfiguration() {
      ++generation.current; setViewValid(false); clearReview();
      if (working.current) {
        setMessage("The setup link changed during an operation. Keep this checkpoint and resolve any pending request, then reload the page. No further transaction can be requested from this view.");
        setProblem(true); return;
      }
      setAccepted(false); setJournal(null); setReturned(null); setRecovery("");
      try {
        const candidate = parseSetupFragment(window.location.hash);
        setConfig(candidate);
        const stored = loadJournal(window.localStorage, candidate); setJournal(stored);
        if (candidate.version === 2 && candidate.sourceCommit !== process.env.BIDBACK_SETUP_SOURCE) {
          setProblem(true);
          setMessage("The source commit does not match this setup build. Open the approved build for this checkpoint. Wallet actions are blocked.");
          return;
        }
        browserJournalLock();
        activeView.current = { generation: generation.current, fragment: window.location.hash }; setViewValid(true);
        setProblem(false); setMessage(stored ? "Saved checkpoint loaded. Verify it before continuing." : "Review the test setup below. Nothing connects or signs automatically.");
      } catch (error) { setConfig(null); setProblem(true); setMessage(error instanceof Error ? error.message : "Setup is unavailable. Keep your existing checkpoint."); }
    }
    readConfiguration(); window.addEventListener("hashchange", readConfiguration);
    return () => { ++generation.current; window.removeEventListener("hashchange", readConfiguration); };
  }, []);
  function viewGuard() {
    const expected = { ...activeView.current };
    return () => { if (expected.generation !== generation.current || expected.fragment !== window.location.hash)
      throw new Error("The setup configuration changed. Reload the page and recover the existing checkpoint before continuing."); };
  }

  useEffect(() => {
    clearReview();
  }, [account.address, account.connector?.uid, account.isConnected, chain.status, chain.chainId]);

  function reloadCheckpoint() {
    if (!config) return;
    clearReview(); setRecovery("");
    try {
      const current = loadJournal(window.localStorage, config);
      if (!current && journal) throw new Error();
      setJournal(current); setProblem(false); setMessage("Checkpoint reloaded. Verification never requests a signature.");
    } catch {
      setViewValid(false); setProblem(true);
      setMessage("The stored checkpoint cannot be read. Keep it and ask for help. Do not clear browser storage.");
    }
  }
  useEffect(() => {
    if (!config) return;
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === journalKey(config)) reloadCheckpoint();
    };
    window.addEventListener("storage", changed); return () => window.removeEventListener("storage", changed);
    // Each displayed snapshot installs its own storage handler.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config, journal]);

  function services(signing?: { wallet: ReviewedWallet; blocked: boolean }): DeploymentServices {
    if (!config || !viewValid || window.self !== window.top) throw new Error("Open the valid setup link directly in its own tab.");
    const assertView = viewGuard(); assertView();
    const epoch = reviewEpoch.current;
    function assertWalletContext() {
      assertView();
      if (epoch !== reviewEpoch.current) throw new Error("Wallet or checkpoint changed. Verify again before continuing.");
    }
    return { rpc: rpc.current!, storage: window.localStorage, lock: browserJournalLock(), async resolveWallet() {
      assertWalletContext();
      const selected = getAccount(wagmi), connector = selected.connector;
      if (!selected.isConnected || !connector || connector.uid !== account.connector?.uid || !selected.address ||
        selected.address.toLowerCase() !== config.roles.deployer.toLowerCase()) throw new Error("Connect the configured test account before requesting an operation.");
      const original = await connector.getProvider();
      assertWalletContext();
      if (signing && (signing.wallet.uid !== connector.uid || signing.wallet.provider !== original))
        throw new Error("The reviewed wallet changed. Verify again before requesting this transaction.");
      let nativeStarted = false;
      function beforeNativeSend(provider: unknown) {
        assertWalletContext();
        if (nativeStarted || !signing || !journal || window.self !== window.top || provider !== original || provider !== signing.wallet.provider)
          throw new Error("The reviewed wallet changed.");
        assertCurrentJournal(window.localStorage, beginAttempt(journal));
        nativeStarted = true;
      }
      const protectedProvider = await getConnectedWalletProvider(wagmi, connector, selected.address, beforeNativeSend);
      return {
        async request(request) {
          try {
            assertWalletContext();
            return await protectedProvider.request(request as Parameters<EIP1193Provider["request"]>[0]);
          } catch (error) {
            // Only a definitive cancellation before entering the native send is
            // retryable. Once entered, propagate uncertainty to the journal.
            if (request.method !== "eth_sendTransaction" || nativeStarted || !signing) throw error;
            signing.blocked = true;
            throw Object.assign(new Error("Wallet or setup changed before approval."), { code: 4001 });
          }
        },
        async assertCurrent() {
          assertWalletContext();
          const current = getAccount(wagmi);
          if (!current.isConnected || current.connector?.uid !== connector.uid || current.address?.toLowerCase() !== config.roles.deployer.toLowerCase() ||
            await connector.getProvider() !== original) throw new Error("The selected wallet changed. Reconnect and verify the checkpoint again.");
          assertWalletContext();
        }
      };
    } };
  }
  async function run(action: () => Promise<void>) {
    if (working.current) return;
    const expectedGeneration = generation.current;
    working.current = true; setBusy(true); setProblem(false);
    try { await action(); }
    catch (error) {
      if (generation.current === expectedGeneration) {
        setProblem(true); clearReview();
        setMessage(error instanceof Error ? error.message : "The operation could not be verified. Nothing is retried automatically.");
      }
    }
    finally { working.current = false; setBusy(false); }
  }
  async function verify(hash?: string) {
    if (!journal) return;
    const assertView = viewGuard(); assertView(); clearReview();
    const epoch = reviewEpoch.current;
    const check = () => {
      assertView();
      if (epoch !== reviewEpoch.current) throw new Error("Wallet or checkpoint changed. Reload and verify again.");
    };
    setMessage("Checking the checkpoint, canonical blocks, contract code and roles. No signature is requested.");
    const checked = await verifyDeployment(journal, services(), hash);
    check();
    const { observations, next } = checked.result, last = observations.at(-1);
    setReturned(null); setJournal(checked.journal); setRecovery("");
    let quote: ExecutionQuote | null = null;
    if (next) {
      try { quote = await quoteExecutionFee(next, rpc.current!); }
      catch (error) {
        check();
        if (checked.journal.version !== 2 || next.index !== 15) throw error;
        setReview({ journal: checked.journal, next, quote: null, relay: false });
        setProblem(true);
        setMessage("The 15 core operations are verified. Export the checkpoint for independent review. The test NFT fee estimate is unavailable. Verify again before requesting it.");
        return;
      }
    }
    check();
    let wallet: ReviewedWallet | undefined;
    if (next && ready && account.connector) {
      const connector = account.connector;
      try {
        const provider = await connector.getProvider();
        if (provider && typeof (provider as EIP1193Provider).request === "function")
          wallet = { uid: connector.uid, provider: provider as EIP1193Provider };
      } catch { /* The checkpoint remains available for read-only recovery. */ }
      check();
    }
    setReview({
      journal: checked.journal, next, quote, wallet, auctionHouse: observations[5]?.receipt?.contractAddress,
      relay: checked.journal.version === 1 && !!last && last.transaction.from.toLowerCase() !== checked.journal.config.roles.deployer.toLowerCase()
    });
    if (next) setMessage(wallet ? "Verified at the observed block. Review the next operation and the full network fee in your wallet."
      : "Verified at the observed block. Connect the configured test wallet and verify again before requesting a transaction.");
    else setMessage(checked.journal.version === 2
      ? "All 17 operations are verified. Test token #1 belongs to the seller. Export the final checkpoint."
      : "All 15 operations are verified. Export the checkpoint for private conservation and manifest preparation.");
  }
  function exportCheckpoint() {
    if (!journal) return;
    assertCurrentJournal(window.localStorage, journal);
    const url = URL.createObjectURL(new Blob([JSON.stringify(journal, null, 2)], { type: "application/json" }));
    const link = document.createElement("a"); link.href = url;
    link.download = journal.version === 1 ? "bidback-testnet-checkpoint.json" :
      `bidback-five-wallet-${completed}${pending ? "-pending" : ""}.json`;
    link.click(); URL.revokeObjectURL(url);
  }
  const matching = !!config && account.address?.toLowerCase() === config.roles.deployer.toLowerCase();
  const pending = journal ? pendingAttempt(journal) : null, confirmed = journal ? confirmedHashes(journal) : [];
  const completed = confirmed.length, total = config ? operationCount(config) : 15;
  const verified = !!review && review.journal === journal && !pending;
  const five = config?.version === 2, scope = approvalScope(completed);
  const distinctApproval = five && scope !== "core";
  const lastHash = pending?.hash ?? (returned?.index === completed ? returned.hash : !pending && confirmed.at(-1));
  const ready = topLevel && viewValid && accepted && account.isConnected && matching && chain.status === "target" && !busy;
  const canSign = ready && !!review?.wallet && review.wallet.uid === account.connector?.uid;
  const notice = <div role="status" aria-live="polite" className={`setup-notice ${problem ? "setup-notice-error" : ""}`}>
    {busy && <span className="setup-spinner" aria-hidden="true" />}{message}
  </div>;

  async function requestTransaction() {
    if (!journal || !verified || !review.next || !review.quote || !canSign || !review.wallet || (distinctApproval && !authorized)) return;
    const { next, quote } = review;
    const signing = { wallet: review.wallet, blocked: false };
    const assertView = viewGuard(); clearReview();
    setMessage("Rechecking the operation and fees before opening your selected wallet. Approve only this test transaction.");
    const result = await requestDeploymentTransaction(journal, next, services(signing), { quote, scope });
    if (result.hash) setReturned({ index: next.index, hash: result.hash });
    assertView(); setJournal(result.journal);
    setMessage(signing.blocked && result.status === "rejected"
      ? "Wallet or setup changed before approval. Nothing was sent. Verify the checkpoint again."
      : result.message);
    setProblem(signing.blocked || result.status === "unknown");
  }

  return <main className="setup-shell">
    <header className="setup-heading">
      <span className="setup-brand" aria-label="BidBack testnet setup">BID<span>BACK</span></span>
      <span className="setup-badge">BASE SEPOLIA / TEST ETH ONLY</span>
    </header>
    <section className="setup-intro">
      <p className="setup-eyebrow">{five ? "Five-wallet setup" : "A controlled start"}</p>
      <h1>Set up BidBack,<br /><span>one approval at a time.</span></h1>
      <p>{five
        ? "Install six contracts, verify them independently, then prepare a test NFT for the seller. This screen never starts an auction."
        : "This isolated screen installs and links the six test contracts. It does not expose auctions, request private keys or use real-value funds."}</p>
    </section>
    {(!journal || !config || !topLevel) && notice}
    {config && topLevel && <>
      <section className="setup-card" aria-labelledby="roles-title">
        <div className="setup-section-label">01 / Review</div>
        <h2 id="roles-title">Your test configuration</h2>
        <Roles config={config} />
        <label className="setup-check">
          <input type="checkbox" checked={accepted} disabled={busy || !viewValid}
            onChange={event => { setAccepted(event.target.checked); clearReview(); }} />
          <span>{five ? "I verified the five roles and source commit. I have approval for the six core deployments on Base Sepolia with test ETH only."
            : "I have reviewed these roles. This setup is for Base Sepolia test ETH only."}</span>
        </label>
        {accepted && viewValid && <div className="setup-wallet">
          <WalletButton />
          {account.isConnected && !matching && <p role="alert">This is not the configured test account. Switch accounts in your selected wallet.</p>}
        </div>}
      </section>
      <section className="setup-card" aria-labelledby="progress-title">
        <div className="setup-section-label">02 / Install & verify</div>
        <div className="setup-progress-title"><h2 id="progress-title">Deployment progress</h2><strong>{completed}<span> / {total}</span></strong></div>
        <progress value={completed} max={total} aria-label={verified ? "Verified deployment operations" : "Saved deployment operations"} />
        {five ? <ol className="setup-stages" aria-label="Setup stages">
          {(["Create contracts", "Links & ownership", "Test NFT"] as const).map((label, index) => {
            const start = [0, 6, 15][index], end = [6, 15, 17][index];
            return <li key={label} aria-current={completed >= start && completed < end ? "step" : undefined}>
              <span>{label}</span><strong>{Math.max(0, Math.min(end, completed) - start)} / {end - start}</strong>
            </li>;
          })}
        </ol> : <p>Six contract creations, three links, six ownership confirmations. Every transaction requires your explicit approval.</p>}
        {!journal ? <button className="setup-primary" disabled={!ready} onClick={() => run(async () => {
          const assertView = viewGuard();
          setMessage("Checking the selected test account and preparing a saved checkpoint. No transaction is requested.");
          const initialized = await initializeDeployment(config, services());
          assertView(); setJournal(initialized); setMessage("Checkpoint saved. Verify the first operation before opening your wallet.");
        })}>Initialize checkpoint &mdash; no transaction</button> : <>
          {notice}
          {verified && review.relay && <p className="setup-notice">Operation {completed}/15 confirmed through a relay. Do not resend it. Your account nonce may stay the same.</p>}
          <div className="setup-actions">
            <button disabled={busy || !viewValid || (!!pending && !pending.hash)} onClick={() => run(() => verify())}>
              {busy ? "Working..." : pending ? "Verify pending transaction" : "Verify checkpoint \u2014 read only"}
            </button>
            {!pending && completed < total && <button disabled={!ready} onClick={() => run(async () => {
              const assertView = viewGuard(); assertView(); clearReview();
              setMessage("Checking wallet and network responses. No signature is requested.");
              await checkWalletReads(journal, services());
              assertView();
              setMessage("Wallet checks passed. No transaction was requested. Verify the checkpoint again before reviewing an operation.");
            })}>Check wallet &mdash; no transaction</button>}
            <button disabled={busy || !viewValid} onClick={reloadCheckpoint}>Reload saved checkpoint</button>
          </div>
          {pending && <div className="setup-pending">
            <h3>{pending.hash ? "Transaction awaiting verification" : "Unresolved transaction attempt"}</h3>
            <p>No new request is allowed until this attempt is resolved. Verification never resends a transaction.
              {!pending.hash && " Find its exact hash in the original wallet history. If you cannot identify it, stop and keep this checkpoint."}</p>
            {pending.hash && <p className="setup-hash">{pending.hash}</p>}
            <label htmlFor="recovery-hash">Recovery transaction hash</label>
            <input id="recovery-hash" value={recovery} disabled={busy} onChange={event => setRecovery(event.target.value)}
              placeholder="0x..." autoComplete="off" spellCheck={false} />
            <button disabled={busy || !viewValid || !recovery.trim()} onClick={() => run(() => verify(recovery.trim()))}>Verify recovery hash &mdash; no signature</button>
          </div>}
          {five && completed === 15 && !pending && <div className="setup-boundary">
            <h3>Pause for independent review</h3>
            <p>Export the 15-operation checkpoint. Have the six contract addresses, source and manifest independently reviewed.
              Run the separate before-P1 check and keep its report. Stop if anything differs.</p>
            <button disabled={busy || !verified} onClick={() => run(async () => exportCheckpoint())}>Export 15-operation checkpoint</button>
          </div>}
          {verified && review.next && review.quote && <div className="setup-operation">
            <Operation config={config} next={review.next} quote={review.quote} auctionHouse={review.auctionHouse} />
            {five && scope === "test-nft" && <div className="setup-warning">
              <strong>Test only / Anyone can mint</strong>
              <p>Someone else could mint token #1 first, even while your wallet is open. Check the recipient and stop if the token already exists or a request fails.
                Keep the checkpoint and transaction hash. Never retry with another token.</p>
            </div>}
            {distinctApproval && <label className="setup-check">
              <input type="checkbox" checked={authorized} disabled={!canSign} onChange={event => setAuthorized(event.target.checked)} />
              <span>{scope === "administration"
                ? "I have separate authorization for this administrative operation and verified its destination and effect."
                : "I saved the core checkpoint, confirmed the independent manifest review and before-P1 check passed, and have separate authorization for this test NFT operation."}</span>
            </label>}
            <button className="setup-primary" disabled={!canSign || (distinctApproval && !authorized)} onClick={() => run(requestTransaction)}>
              {five ? "Review this transaction in my wallet" : "Review this transaction in MetaMask"}
            </button>
          </div>}
          {verified && completed === total && <p className="setup-complete">All operations are verified. No auction was created. Keep the checkpoint for independent review.</p>}
        </>}
        {lastHash && <div key={lastHash} className="setup-last-hash">
          <h3>Keep this transaction hash</h3><p className="setup-hash">{lastHash}</p>
          <a href={`https://sepolia.basescan.org/tx/${lastHash}`} target="_blank" rel="noreferrer">View on Base Sepolia explorer &nearr;</a>
        </div>}
      </section>
      <section className="setup-card" aria-labelledby="checkpoint-title">
        <div className="setup-section-label">03 / Keep your place</div>
        <h2 id="checkpoint-title">Checkpoint & recovery</h2>
        <p>Saved in this browser before each transaction request. Keep exports private. They contain role addresses and recorded transaction hashes.
          Importing never replaces an existing checkpoint or requests a signature.</p>
        <div className="setup-actions">
          <button disabled={!journal || busy} onClick={() => run(async () => exportCheckpoint())}>Export checkpoint</button>
          <label className="setup-file">Import checkpoint<input type="file" accept="application/json,.json" disabled={busy || !viewValid}
            onChange={event => {
              const file = event.target.files?.[0]; event.target.value = ""; if (!file) return;
              run(async () => {
                const assertView = viewGuard(); clearReview();
                if (file.size > 100_000) throw new Error("This checkpoint is too large.");
                const text = await file.text(); assertView();
                const imported = await importJournal(text, config, window.localStorage, browserJournalLock());
                assertView(); setJournal(imported); setRecovery("");
                setMessage("Checkpoint imported locally. Verify it before continuing. Nothing was sent.");
              });
            }} /></label>
        </div>
        <p className="setup-small">Never import a wallet key or seed phrase. If a request has an uncertain result, preserve the checkpoint and recover its hash.
          Do not clear browser storage to retry.</p>
      </section>
    </>}
    <footer className="setup-footer">Isolated setup / No auction routes / No private keys / No automatic signatures</footer>
  </main>;
}
