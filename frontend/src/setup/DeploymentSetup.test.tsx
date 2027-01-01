import React from "react";
import { act, fireEvent, render, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Address, type Hex } from "viem";
const mocks = vi.hoisted(() => ({ account: { address: undefined as string | undefined, isConnected: false, connector: undefined as unknown },
  check: vi.fn(), initialize: vi.fn(), verify: vi.fn(), quote: vi.fn(), request: vi.fn(), readRpc: vi.fn(), provider: vi.fn(), getAccount: vi.fn() }));
vi.mock("wagmi", () => ({ useAccount: () => mocks.account, useConfig: () => ({}) }));
vi.mock("wagmi/actions", () => ({ getAccount: () => mocks.getAccount() }));
vi.mock("@/components/WalletButton", () => ({ WalletButton: () => <button>Connect test wallet</button> }));
vi.mock("@/lib/useActiveWalletChain", () => ({ useActiveWalletChain: () => ({ status: "target", chainId: 84532 }) }));
vi.mock("@/lib/walletProvider", () => ({ getConnectedWalletProvider: (...args: unknown[]) => mocks.provider(...args) }));
vi.mock("./deploymentDispatch", () => ({ createSetupReadRpc: () => ({ request: mocks.readRpc }),
  checkWalletReads: (...args: unknown[]) => mocks.check(...args),
  initializeDeployment: (...args: unknown[]) => mocks.initialize(...args), verifyDeployment: (...args: unknown[]) => mocks.verify(...args),
  quoteExecutionFee: (...args: unknown[]) => mocks.quote(...args), requestDeploymentTransaction: (...args: unknown[]) => mocks.request(...args) }));
import { DeploymentSetup } from "./DeploymentSetup";
import { createUnsignedTestnetDeploymentPlan } from "@/lib/testnetDeploymentPlan";
import { beginAttempt, newJournal, parseJournal, parseSetupConfig, saveJournal, updateAttempt } from "./deploymentSession";

const address = `0x${"ef".repeat(20)}` as Address, hash = `0x${"ab".repeat(32)}` as Hex;
const config = parseSetupConfig({ version: 1, chainId: 84532, roles: { deployer: address, finalOwner: address, feeRecipient: address } });
const journal = () => newJournal(config, 37, { number: "0x10", hash });
const intent = () => createUnsignedTestnetDeploymentPlan({ chainId: 84532, roles: config.roles, startingNonce: 37 }).next({ chainId: 84532, account: address, nonce: 37 })!;
const fragment = (account = address) => `#setup=${encodeURIComponent(JSON.stringify({ version: 1, chainId: 84532, roles: { deployer: account, finalOwner: account, feeRecipient: account } }))}`;

beforeEach(() => {
  window.localStorage.clear(); window.history.replaceState(null, "", fragment());
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: vi.fn((_name, _options, action) => action({ name: "lock" })) } });
  mocks.account = { address: undefined, isConnected: false, connector: undefined };
  for (const mock of [mocks.check, mocks.initialize, mocks.verify, mocks.quote, mocks.request, mocks.readRpc, mocks.provider, mocks.getAccount]) mock.mockReset();
  mocks.initialize.mockResolvedValue(journal());
  mocks.verify.mockResolvedValue({ journal: journal(), result: { status: "verified", next: intent(), observations: [], anchor: { number: 16n, hash } } });
  mocks.quote.mockResolvedValue({ gas: 120000n, maxFeePerGas: 21n, maxPriorityFeePerGas: 1n, maxExecutionFeeWei: 2520000n });
  mocks.request.mockResolvedValue({ journal: updateAttempt(beginAttempt(journal()), "submitted", hash), status: "submitted", hash, message: "Submitted. Verify before continuing." });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function testConnector() {
  const raw = { request: vi.fn() };
  return { uid: "chosen", getProvider: vi.fn(async () => raw) };
}
function connect() { mocks.account = { address, isConnected: true, connector: testConnector() }; }
describe("isolated setup screen", () => {
  it("renders configuration without connecting, reading RPC or requesting transactions automatically", async () => {
    render(<DeploymentSetup />);
    expect(await screen.findByRole("heading", { name: "Your test configuration" })).toBeInTheDocument();
    expect(screen.getAllByText(address)).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Connect test wallet" })).not.toBeInTheDocument();
    expect(mocks.readRpc).not.toHaveBeenCalled(); expect(mocks.initialize).not.toHaveBeenCalled(); expect(mocks.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox")); expect(screen.getByRole("button", { name: "Connect test wallet" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Initialize checkpoint/ })).toBeDisabled();
  });
  it("requires initialization and read-only verification before an explicit single transaction click", async () => {
    connect(); render(<DeploymentSetup />); await screen.findByRole("checkbox"); fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Initialize checkpoint/ }));
    await screen.findByRole("button", { name: /Verify checkpoint/ }); expect(mocks.request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    const send = await screen.findByRole("button", { name: "Review this transaction in MetaMask" });
    expect(screen.getByText(/This estimate excludes Base data charges/)).toBeInTheDocument();
    fireEvent.click(send); fireEvent.click(send);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    await screen.findByRole("heading", { name: "Transaction awaiting verification" });
    expect(screen.getByRole("link", { name: /Base Sepolia explorer/ })).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${hash}`);
    expect(screen.queryByRole("button", { name: "Review this transaction in MetaMask" })).not.toBeInTheDocument();
  });
  it("verifies a pending relay without a wallet and preserves the submitted hash and verified nonce", async () => {
    let six = journal();
    for (let n = 1; n <= 6; n++) six = updateAttempt(beginAttempt(six), "confirmed", `0x${String(n).repeat(64)}`);
    const submitted = updateAttempt(beginAttempt(six), "submitted", hash);
    const seven = updateAttempt(submitted, "confirmed", hash);
    const observations = seven.attempts.map(({ index, hash }) => ({ transaction: { hash, from: index === 6 ? `0x${"34".repeat(20)}` : address } }));
    saveJournal(window.localStorage, submitted);
    mocks.verify.mockResolvedValueOnce({ journal: seven, result: { status: "verified", observations,
      next: { ...intent(), index: 7, kind: "link", nonce: 43 } } });
    render(<DeploymentSetup />);
    const oldLink = await screen.findByRole("link", { name: /Base Sepolia explorer/ });
    expect(oldLink).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${hash}`);
    expect(mocks.verify).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Verify pending transaction" }));
    const notice = await screen.findByText(/Operation 7\/15 confirmed through a relay/);
    expect(notice).toHaveTextContent(/Do not resend.*nonce may stay the same/);
    expect(screen.getByText("43")).toBeVisible();
    expect(mocks.verify.mock.calls[0][2]).toBeUndefined();
    expect(screen.getByRole("link", { name: /Base Sepolia explorer/ })).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${hash}`);
    expect(screen.getByRole("button", { name: /Review this transaction/ })).toBeDisabled();
    expect(mocks.request).not.toHaveBeenCalled(); expect(mocks.provider).not.toHaveBeenCalled();
  });
  it("replaces the explorer link after explicit recovery of a direct transaction", async () => {
    const submitted = updateAttempt(beginAttempt(journal()), "submitted", hash);
    const recovered = `0x${"cd".repeat(32)}` as Hex;
    saveJournal(window.localStorage, submitted);
    mocks.verify.mockResolvedValueOnce({ journal: updateAttempt(submitted, "confirmed", recovered),
      result: { status: "verified", observations: [{ transaction: { hash: recovered, from: address } }],
        next: { ...intent(), index: 1, nonce: 38 } } });
    render(<DeploymentSetup />);
    const oldLink = await screen.findByRole("link", { name: /Base Sepolia explorer/ });
    expect(oldLink).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${hash}`);
    fireEvent.change(screen.getByLabelText("Recovery transaction hash"), { target: { value: recovered } });
    fireEvent.click(screen.getByRole("button", { name: /Verify recovery hash/ }));
    await screen.findByText(/Verified at the observed block/);
    expect(mocks.verify.mock.calls[0][2]).toBe(recovered);
    expect(oldLink).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Base Sepolia explorer/ })).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${recovered}`);
    expect(screen.getByRole("button", { name: /Review this transaction/ })).toBeDisabled();
    expect(mocks.request).not.toHaveBeenCalled(); expect(mocks.provider).not.toHaveBeenCalled();
  });
  it("restores the latest confirmed link and removes it when the configuration changes", async () => {
    const confirmed = updateAttempt(beginAttempt(journal()), "confirmed", hash);
    saveJournal(window.localStorage, confirmed);
    render(<DeploymentSetup />);
    const link = await screen.findByRole("link", { name: /Base Sepolia explorer/ });
    expect(link).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${hash}`);
    act(() => { window.history.replaceState(null, "", fragment(`0x${"34".repeat(20)}`)); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    expect(screen.queryByRole("link", { name: /Base Sepolia explorer/ })).not.toBeInTheDocument();
    expect(mocks.verify).not.toHaveBeenCalled();
  });
  it("does not label a case-only sender difference as a relay", async () => {
    const confirmed = updateAttempt(beginAttempt(journal()), "confirmed", hash);
    saveJournal(window.localStorage, confirmed);
    mocks.verify.mockResolvedValueOnce({ journal: confirmed, result: { status: "verified",
      observations: [{ transaction: { hash, from: `0x${"EF".repeat(20)}` } }], next: { ...intent(), index: 1 } } });
    render(<DeploymentSetup />);
    fireEvent.click(await screen.findByRole("button", { name: /Verify checkpoint/ }));
    await screen.findByText(/Verified at the observed block/);
    expect(screen.queryByText(/confirmed through a relay/)).not.toBeInTheDocument();
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("retains a returned hash if storage contains only the write-ahead attempt", async () => {
    connect(); saveJournal(window.localStorage, journal());
    const written = beginAttempt(journal());
    mocks.request.mockResolvedValueOnce({ journal: written, hash, status: "unknown", message: "Recover the transaction." });
    render(<DeploymentSetup />);
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Review this transaction/ }));
    await screen.findByRole("heading", { name: "Unresolved transaction attempt" });
    saveJournal(window.localStorage, written);
    fireEvent.click(screen.getByRole("button", { name: /Reload saved checkpoint/ }));
    expect(screen.getByText(hash)).toBeVisible();
    expect(screen.getByRole("link", { name: /Base Sepolia explorer/ })).toHaveAttribute("href", `https://sepolia.basescan.org/tx/${hash}`);
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it.each([true, false])("checks the wallet only on demand and clears the quote (success: %s)", async success => {
    connect(); saveJournal(window.localStorage, journal());
    const failure = "Wallet nonce unavailable. No transaction was requested.";
    if (!success) mocks.check.mockRejectedValueOnce(new Error(failure));
    render(<DeploymentSetup />);
    const check = await screen.findByRole("button", { name: "Check wallet — no transaction" });
    expect(check).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    await screen.findByRole("button", { name: "Review this transaction in MetaMask" });
    await waitFor(() => expect(check).toBeEnabled());
    expect(mocks.check).not.toHaveBeenCalled();
    fireEvent.click(check); fireEvent.click(check);
    const status = await screen.findByText(success ? /Wallet checks passed/ : failure);
    expect(screen.getByRole("region", { name: "Deployment progress" })).toContainElement(status);
    expect(mocks.check).toHaveBeenCalledTimes(1);
    expect(mocks.check.mock.calls[0][0]).toEqual(journal());
    expect(mocks.request).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /Review this transaction/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export checkpoint" })).toBeEnabled();
  });
  it("loads unresolved attempts as blocked recovery, and verification never requests a transaction", async () => {
    saveJournal(window.localStorage, updateAttempt(beginAttempt(journal()), "unknown", null));
    render(<DeploymentSetup />); await screen.findByRole("heading", { name: "Unresolved transaction attempt" });
    expect(screen.queryByRole("button", { name: /Check wallet/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review this transaction in MetaMask" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Recovery transaction hash"), { target: { value: hash } });
    fireEvent.click(screen.getByRole("button", { name: /Verify recovery hash/ }));
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledTimes(1));
    expect(mocks.verify.mock.calls[0][2]).toBe(hash); expect(mocks.request).not.toHaveBeenCalled();
  });
  it.each(["invalid-fragment", "no-locks", "corrupt-storage"])("shows a clear blocked state for %s without wallet controls", async change => {
    if (change === "invalid-fragment") window.history.replaceState(null, "", "#setup=invalid");
    if (change === "no-locks") Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
    if (change === "corrupt-storage") window.localStorage.setItem(`bidback-setup:v1:84532:${address}`, "not json");
    render(<DeploymentSetup />);
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Your test configuration" })).not.toBeInTheDocument());
    expect(screen.getByRole("status").textContent).toMatch(/invalid|incompatible|safely lock|unavailable/i);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument(); expect(mocks.request).not.toHaveBeenCalled();
  });
  it("keeps wallet controls absent inside an iframe from the first render", async () => {
    const actual = window;
    const framed = new Proxy(actual, { get(target, key) { if (key === "top") return {}; if (key === "self") return actual; return Reflect.get(target, key, target); } });
    vi.stubGlobal("window", framed);
    render(<DeploymentSetup />);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument(); expect(screen.queryByRole("button", { name: "Connect test wallet" })).not.toBeInTheDocument();
    await screen.findByText(/unavailable inside a frame/); expect(mocks.request).not.toHaveBeenCalled();
  });
  it("invalidates verification when the connected account changes", async () => {
    saveJournal(window.localStorage, journal()); connect(); const view = render(<DeploymentSetup />);
    await screen.findByRole("checkbox"); fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    await screen.findByRole("button", { name: "Review this transaction in MetaMask" });
    mocks.account = { ...mocks.account, address: `0x${"34".repeat(20)}` }; view.rerender(<DeploymentSetup />);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Review this transaction in MetaMask" })).not.toBeInTheDocument());
    expect(screen.getByRole("alert")).toHaveTextContent(/not the configured/);
  });
  it("does not restore a stale verified operation after a setup fragment changes during its reads", async () => {
    saveJournal(window.localStorage, journal()); let resolve!: (value: unknown) => void;
    mocks.verify.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    render(<DeploymentSetup />); await screen.findByRole("button", { name: /Verify checkpoint/ });
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    await waitFor(() => expect(mocks.verify).toHaveBeenCalledTimes(1));
    act(() => { window.history.replaceState(null, "", fragment(`0x${"34".repeat(20)}`)); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await act(async () => resolve({ journal: journal(), result: { status: "verified", next: intent() } }));
    expect(screen.getByRole("status")).toHaveTextContent(/setup link changed/);
    expect(screen.queryByRole("button", { name: "Review this transaction in MetaMask" })).not.toBeInTheDocument();
    expect(mocks.quote).not.toHaveBeenCalled(); expect(mocks.request).not.toHaveBeenCalled();
    expect(screen.getAllByText(address)).toHaveLength(3); // Keep the original roles while the old operation settles.
  });
  it("the dispatch service rejects the changed configuration during a pending preflight", async () => {
    connect(); saveJournal(window.localStorage, journal());
    let resolve!: (value: unknown) => void;
    mocks.request.mockImplementationOnce(async (_journal, _intent, services) => {
      await new Promise(done => { resolve = done; });
      return services.resolveWallet(); // Must fail on the captured generation before reaching any wallet.
    });
    render(<DeploymentSetup />); await screen.findByRole("checkbox"); fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Review this transaction in MetaMask" }));
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    act(() => { window.history.replaceState(null, "", fragment(`0x${"34".repeat(20)}`)); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await act(async () => resolve(undefined));
    expect(mocks.provider).not.toHaveBeenCalled(); expect(screen.getByRole("status")).toHaveTextContent(/setup link changed/);
  });
  it("invalidates a stale initialization result after a fragment change", async () => {
    connect(); let resolve!: (value: unknown) => void; mocks.initialize.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    render(<DeploymentSetup />); await screen.findByRole("checkbox"); fireEvent.click(screen.getByRole("checkbox")); fireEvent.click(screen.getByRole("button", { name: /Initialize checkpoint/ }));
    await waitFor(() => expect(mocks.initialize).toHaveBeenCalledTimes(1));
    act(() => { window.history.replaceState(null, "", fragment(`0x${"34".repeat(20)}`)); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await act(async () => resolve(journal()));
    expect(screen.getByRole("status")).toHaveTextContent(/setup link changed/); expect(screen.queryByRole("button", { name: /Verify checkpoint/ })).not.toBeInTheDocument();
  });
});

describe("five-wallet review, authorization and recovery", () => {
  const sourceCommit = "a".repeat(40), deployer = `0x${"12".repeat(20)}` as Address;
  const roles = { deployer, finalOwner: deployer, feeRecipient: `0x${"23".repeat(20)}`,
    seller: `0x${"34".repeat(20)}`, bidderA: `0x${"45".repeat(20)}`, bidderB: `0x${"56".repeat(20)}` };
  const five = parseSetupConfig({ version: 2, chainId: 84532, sourceCommit, roles });
  const link = `#setup=${encodeURIComponent(JSON.stringify(five))}`;
  beforeEach(() => {
    vi.stubEnv("BIDBACK_SETUP_SOURCE", sourceCommit);
    window.history.replaceState(null, "", link);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });
  function checkpoint(count: number) {
    const attempts = Array.from({ length: count }, (_, index) =>
      ({ index, phase: "confirmed", hash: `0x${(index + 1).toString(16).padStart(64, "0")}` }));
    const saved = parseJournal(JSON.stringify({ ...newJournal(five, 37, { number: "0x10", hash }), attempts, revision: 3 * count }));
    saveJournal(window.localStorage, saved);
    mocks.account = { address: deployer, isConnected: true, connector: testConnector() };
    const next = count === 17 ? null : {
      ...intent(), index: count, nonce: 37 + count, account: deployer,
      module: count >= 15 ? "LocalERC721" : "NFTVault",
      kind: count === 16 ? "mint" : count === 15 ? "create" : count === 6 ? "link" : "ownership",
      to: count === 15 ? null : `0x${"67".repeat(20)}`
    };
    const observations = attempts.map(({ hash }) => ({ transaction: { hash, from: deployer }, receipt: { contractAddress: `0x${"89".repeat(20)}` } }));
    mocks.verify.mockResolvedValue({ journal: saved, result: { status: "verified", next, observations } });
    return saved;
  }
  async function review() {
    fireEvent.click(await screen.findByRole("checkbox", { name: /five roles/ }));
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    return screen.findByRole("button", { name: /Review this transaction/ });
  }
  it("discloses all five roles and approved source without a connection or RPC", async () => {
    render(<DeploymentSetup />);
    for (const value of [...new Set(Object.values(roles)), sourceCommit]) expect(await screen.findByText(value)).toBeVisible();
    expect(screen.getByRole("progressbar")).toHaveAttribute("max", "17");
    expect(screen.queryByRole("button", { name: "Connect test wallet" })).toBeNull();
    expect(mocks.provider).not.toHaveBeenCalled(); expect(mocks.readRpc).not.toHaveBeenCalled();
  });
  it("hides wallet controls on an unapproved build while allowing a saved checkpoint export", async () => {
    checkpoint(6);
    vi.stubEnv("BIDBACK_SETUP_SOURCE", "c".repeat(40));
    render(<DeploymentSetup />);
    await screen.findByText(/source commit does not match/);
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Connect test wallet" })).toBeNull();
    expect(screen.getByRole("button", { name: /Verify checkpoint/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Export checkpoint" })).toBeEnabled();
    expect(mocks.verify).not.toHaveBeenCalled(); expect(mocks.request).not.toHaveBeenCalled();
  });
  it.each([6, 9, 15, 16])("requires a fresh independent authorization for each operation at index %i", async index => {
    const saved = checkpoint(index);
    const rejected = updateAttempt(beginAttempt(saved), "rejected", null);
    mocks.request.mockResolvedValueOnce({ journal: rejected, status: "rejected", message: "Rejected in the wallet." });
    render(<DeploymentSetup />);
    const request = await review();
    expect(request).toBeDisabled();
    const approve = screen.getByRole("checkbox", { name: index < 15 ? /administrative operation/ : /before-P1 check/ });
    if (index >= 15) {
      expect(screen.getByText(/Anyone can mint/)).toBeVisible();
      if (index === 16) {
        expect(screen.getByRole("heading", { name: /Mint test token #1/ })).toBeVisible();
        expect(screen.getAllByText(roles.seller)).toHaveLength(2);
      }
    }
    fireEvent.click(approve);
    expect(request).toBeEnabled();
    fireEvent.click(request); fireEvent.click(request);
    await screen.findByText("Rejected in the wallet.");
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls[0][3]).toMatchObject({
      scope: index < 15 ? "administration" : "test-nft", quote: { maxExecutionFeeWei: 2520000n }
    });
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    expect(await screen.findByRole("button", { name: /Review this transaction/ })).toBeDisabled();
    expect(mocks.request).toHaveBeenCalledTimes(1);
  });
  it("stops a raw provider swap even when the connector uid is unchanged", async () => {
    checkpoint(6);
    mocks.getAccount.mockImplementation(() => mocks.account);
    mocks.request.mockImplementationOnce((_journal, _intent, services) => services.resolveWallet());
    render(<DeploymentSetup />);
    const request = await review();
    mocks.account.connector = testConnector();
    fireEvent.click(screen.getByRole("checkbox", { name: /administrative operation/ }));
    fireEvent.click(request);
    await screen.findByText(/reviewed wallet changed/i);
    expect(mocks.provider).not.toHaveBeenCalled();
  });
  it.each([false, true])("distinguishes a failed final read from a timeout after native entry (%s)", async entered => {
    const saved = checkpoint(16);
    const raw = await (mocks.account.connector as ReturnType<typeof testConnector>).getProvider();
    mocks.getAccount.mockImplementation(() => mocks.account);
    const failure = new Error("RPC timeout");
    mocks.provider.mockImplementationOnce(async (_config, _connector, _address, guard) => ({
      async request() {
        if (entered) guard(raw);
        throw failure;
      }
    }));
    const caught = vi.fn();
    mocks.request.mockImplementationOnce(async (_journal, _intent, services) => {
      const wallet = await services.resolveWallet();
      saveJournal(window.localStorage, beginAttempt(saved));
      try { await wallet.request({ method: "eth_sendTransaction", params: [] }); }
      catch (error) { caught(error); throw error; }
    });
    render(<DeploymentSetup />);
    const request = await review();
    fireEvent.click(screen.getByRole("checkbox", { name: /before-P1 check/ }));
    fireEvent.click(request);
    await waitFor(() => expect(caught).toHaveBeenCalledOnce());
    if (entered) expect(caught.mock.calls[0][0]).toBe(failure);
    else expect(caught.mock.calls[0][0]).toMatchObject({ code: 4001 });
  });
  it("blocks native dispatch if the link changes during the final provider read", async () => {
    const saved = checkpoint(16);
    const raw = await (mocks.account.connector as ReturnType<typeof testConnector>).getProvider();
    mocks.getAccount.mockImplementation(() => mocks.account);
    let release!: () => void;
    mocks.provider.mockImplementationOnce(async (_config, _connector, _address, guard) => ({
      async request() {
        await new Promise<void>(resolve => { release = resolve; });
        guard(raw);
        return raw.request();
      }
    }));
    const rejected = vi.fn();
    mocks.request.mockImplementationOnce(async (_journal, _intent, services) => {
      const wallet = await services.resolveWallet();
      saveJournal(window.localStorage, beginAttempt(saved));
      try { await wallet.request({ method: "eth_sendTransaction", params: [] }); }
      catch (error) { rejected(error); throw error; }
    });
    render(<DeploymentSetup />);
    const request = await review();
    fireEvent.click(screen.getByRole("checkbox", { name: /before-P1 check/ }));
    fireEvent.click(request);
    await waitFor(() => expect(release).toBeTypeOf("function"));
    act(() => { window.history.replaceState(null, "", fragment()); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    await act(async () => release());
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ code: 4001 }));
    expect(raw.request).not.toHaveBeenCalled();
  });
  it("exports the exact 15-step private checkpoint for independent review with no NFT request", async () => {
    const saved = checkpoint(15);
    const createObjectURL = vi.fn(() => "blob:checkpoint");
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL: vi.fn() });
    const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<DeploymentSetup />);
    const button = await screen.findByRole("button", { name: /Export 15-operation/ });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    expect(download.mock.instances[0]).toHaveProperty("download", "bidback-five-wallet-15.json");
    const file = createObjectURL.mock.calls[0] as unknown as [Blob];
    const reader = new FileReader();
    const raw = await new Promise<string>(resolve => { reader.onload = () => resolve(String(reader.result)); reader.readAsText(file[0]); });
    expect(JSON.parse(raw)).toEqual(saved);
    expect(mocks.provider).not.toHaveBeenCalled(); expect(mocks.request).not.toHaveBeenCalled();
  });
  it("invalidates pending fee reads on an account change, even if the original account returns", async () => {
    checkpoint(15);
    let resolve!: (value: unknown) => void;
    mocks.quote.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const view = render(<DeploymentSetup />);
    fireEvent.click(await screen.findByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Verify checkpoint/ }));
    await waitFor(() => expect(mocks.quote).toHaveBeenCalledTimes(1));
    mocks.account.address = roles.seller; view.rerender(<DeploymentSetup />);
    mocks.account.address = deployer; view.rerender(<DeploymentSetup />);
    await act(async () => resolve({ gas: 1n, maxExecutionFeeWei: 2n }));
    expect(screen.getByRole("status")).toHaveTextContent(/changed/);
    expect(screen.queryByRole("button", { name: /Review this transaction/ })).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("only reports a complete mint after a fresh read of 17 operations", async () => {
    checkpoint(17); render(<DeploymentSetup />);
    expect(screen.queryByText(/All operations are verified/)).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /Verify checkpoint/ }));
    await screen.findByText(/Test token #1 belongs to the seller/);
    expect(screen.queryByRole("button", { name: /Review this transaction/ })).toBeNull();
    expect(mocks.quote).not.toHaveBeenCalled(); expect(mocks.request).not.toHaveBeenCalled();
  });
  it("keeps the independently verified core export available when the next NFT fee cannot be estimated", async () => {
    checkpoint(15);
    mocks.quote.mockRejectedValueOnce(new Error("RPC unavailable"));
    render(<DeploymentSetup />);
    fireEvent.click(await screen.findByRole("button", { name: /Verify checkpoint/ }));
    await screen.findByText(/test NFT fee estimate is unavailable/);
    expect(screen.getByRole("button", { name: /Export 15-operation/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /Review this transaction/ })).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
