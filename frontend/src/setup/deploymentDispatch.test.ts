import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Address, type Hex } from "viem";
const confirmation = vi.hoisted(() => vi.fn());
vi.mock("@/lib/testnetDeploymentConfirmation", () => ({ confirmTestnetDeployment: confirmation }));
import { createUnsignedTestnetDeploymentPlan, type UnsignedDeploymentIntent } from "@/lib/testnetDeploymentPlan";
import { approvalScope, beginAttempt, confirmedHashes, loadJournal, newJournal, parseJournal, parseSetupConfig, pendingAttempt, saveJournal, updateAttempt, type DeploymentJournal } from "./deploymentSession";
import { checkWalletReads, createSetupReadRpc, initializeDeployment, quoteExecutionFee, requestDeploymentTransaction, verifyDeployment, type DeploymentServices } from "./deploymentDispatch";
const account = `0x${"12".repeat(20)}` as Address, hash = `0x${"ab".repeat(32)}` as Hex;
const sourceCommit = "a".repeat(40);
function fixture({ walletNonce = "0x25", rpcNonce = "0x25", five = false }: { walletNonce?: unknown; rpcNonce?: unknown; five?: boolean } = {}) {
  const config = parseSetupConfig(five ? { version: 2, chainId: 84532, sourceCommit, roles: {
    deployer: account, finalOwner: account, feeRecipient: `0x${"23".repeat(20)}`, seller: `0x${"34".repeat(20)}`,
    bidderA: `0x${"45".repeat(20)}`, bidderB: `0x${"56".repeat(20)}`
  } } : { version: 1, chainId: 84532, roles: { deployer: account, finalOwner: account, feeRecipient: account } });
  const journal = newJournal(config, 37, { number: "0x10", hash });
  const values = new Map<string, string>(), storage = { getItem: vi.fn((key: string) => values.get(key) ?? null), setItem: vi.fn((key: string, value: string) => { values.set(key, value); }) };
  saveJournal(storage, journal);
  const { deployer, finalOwner, feeRecipient } = config.roles;
  const intent = createUnsignedTestnetDeploymentPlan({ chainId: 84532, roles: { deployer, finalOwner, feeRecipient }, startingNonce: 37 }).next({ chainId: 84532, account, nonce: 37 })!;
  confirmation.mockResolvedValue({ status: "verified", anchor: { number: 16n, hash }, next: intent, observations: [], scope: "trusted-rpc-observation; not-wallet-capability-or-L1-finality" });
  const rpc = { request: vi.fn(async ({ method }: { method: string }): Promise<unknown> => {
    if (method === "eth_getTransactionCount") return rpcNonce;
    if (method === "eth_estimateGas") return "0x186a0";
    if (method === "eth_gasPrice") return "0xa";
    if (method === "eth_maxPriorityFeePerGas") return "0x1";
    if (method === "eth_getBalance") return "0xffffffffff";
    if (method === "eth_call") return `0x${"1".padStart(64, "0")}`;
    throw Error("Unexpected RPC method");
  }) };
  const wallet = { assertCurrent: vi.fn(async () => {}), request: vi.fn(async ({ method, params }: { method: string; params: readonly unknown[] }): Promise<unknown> => {
    if (method === "eth_accounts") return [account];
    if (method === "eth_chainId") return "0x14a34";
    if (method === "eth_getTransactionCount") return walletNonce;
    if (method === "eth_sendTransaction") {
      expect(pendingAttempt(loadJournal(storage, config)!)?.phase).toBe("dispatching");
      expect(params).toHaveLength(1); return hash;
    }
    throw Error("Unexpected wallet method");
  }) };
  const services: DeploymentServices = { rpc, storage, lock: async (_name, action) => action(), resolveWallet: vi.fn(async () => wallet) };
  const sends = () => wallet.request.mock.calls.filter(([request]) => request.method === "eth_sendTransaction");
  return { config, journal, intent, values, storage, rpc, wallet, services, sends };
}
beforeEach(() => confirmation.mockReset());

describe("recovery of mined relay calls", () => {
  it.each(["missing", "different", "same"])("requires the recorded hash (%s)", async mode => {
    const f = fixture({ rpcNonce: "0x2b" });
    let journal = f.journal;
    for (let n = 1; n <= 6; n++) {
      const creation: Hex = `0x${String(n).padStart(64, "0")}`;
      journal = updateAttempt(updateAttempt(beginAttempt(journal), "submitted", creation), "confirmed", creation);
    }
    const pending = mode === "missing" ? beginAttempt(journal) :
      updateAttempt(beginAttempt(journal), "submitted", mode === "same" ? hash : `0x${"cd".repeat(32)}`);
    saveJournal(f.storage, pending);
    confirmation.mockResolvedValue({ status: "verified", observations: [{ transaction: { from: "0x" + "34".repeat(20) } }] });
    const verification = verifyDeployment(pending, f.services, mode === "same" ? undefined : hash);
    if (mode === "same") expect(confirmedHashes((await verification).journal)).toHaveLength(7);
    else {
      await expect(verification).rejects.toThrow(/saved transaction hash/);
      expect(loadJournal(f.storage, f.config)).toEqual(pending);
    }
    expect(confirmation.mock.calls[0][2].nonce).toBe(43);
    expect(f.services.resolveWallet).not.toHaveBeenCalled();
    expect(f.sends()).toHaveLength(0);
  });
});

describe("one explicit setup transaction request", () => {
  it("persists write-ahead before a single zero-value type2 creation and saves its hash", async () => {
    const f = fixture(), result = await requestDeploymentTransaction(f.journal, f.intent, f.services);
    expect(result.status).toBe("submitted"); expect(result.hash).toBe(hash); expect(f.sends()).toHaveLength(1);
    const transaction = f.sends()[0][0].params[0] as Record<string, unknown>;
    expect(transaction).toEqual({ from: account, data: f.intent.data, value: "0x0", type: "0x2", chainId: "0x14a34", nonce: "0x25", gas: "0x1d4c0", maxFeePerGas: "0x15", maxPriorityFeePerGas: "0x1" });
    expect("to" in transaction).toBe(false); expect("authorizationList" in transaction).toBe(false);
    expect(pendingAttempt(loadJournal(f.storage, f.config)!)?.hash).toBe(hash);
    expect(confirmedHashes(result.journal)).toHaveLength(0);
  });
  it("uses the exact destination for a verified contract call", async () => {
    const f = fixture(), target = `0x${"34".repeat(20)}` as Address;
    const intent = { ...f.intent, to: target, kind: "ownership" as const, data: "0x1234" as Hex };
    confirmation.mockResolvedValue({ status: "verified", next: intent });
    await requestDeploymentTransaction(f.journal, intent, f.services);
    expect((f.sends()[0][0].params[0] as { to: string }).to).toBe(target);
  });
  it.each(["unverified", "changed-intent", "wallet", "account", "chain", "rpc-nonce", "wallet-nonce", "fee", "balance", "storage", "lock"])("fails closed before dispatch on %s", async change => {
    const f = fixture(), originalRpc = f.rpc.request.getMockImplementation()!, originalWallet = f.wallet.request.getMockImplementation()!;
    if (change === "unverified") confirmation.mockResolvedValue({ status: "blocked", reason: "code" });
    if (change === "changed-intent") confirmation.mockResolvedValue({ status: "verified", next: { ...f.intent, data: "0x00" } });
    if (change === "wallet") f.services.resolveWallet = async () => { throw Error("No connected wallet"); };
    if (change === "account") f.wallet.request.mockImplementation(async request => request.method === "eth_accounts" ? [`0x${"34".repeat(20)}`] : originalWallet(request));
    if (change === "chain") f.wallet.request.mockImplementation(async request => request.method === "eth_chainId" ? "0x1" : originalWallet(request));
    if (change === "wallet-nonce") f.wallet.request.mockImplementation(async request => request.method === "eth_getTransactionCount" ? "0x26" : originalWallet(request));
    if (["rpc-nonce", "fee", "balance"].includes(change)) f.rpc.request.mockImplementation(async request =>
      change === "rpc-nonce" && request.method === "eth_getTransactionCount" ? "0x26" :
        change === "fee" && request.method === "eth_gasPrice" ? "0x00" :
          change === "balance" && request.method === "eth_getBalance" ? "0x0" : originalRpc(request));
    if (change === "storage") f.storage.setItem.mockImplementation(() => { throw Error("Quota exceeded"); });
    if (change === "lock") f.services.lock = async () => { throw Error("Web Locks unavailable"); };
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services)).rejects.toThrow(); expect(f.sends()).toHaveLength(0);
  });
  it("rejects a stale checkpoint and an existing unknown attempt without contacting the wallet", async () => {
    const f = fixture(), unknown = updateAttempt(beginAttempt(f.journal), "unknown", null); saveJournal(f.storage, unknown);
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services)).rejects.toThrow(/changed/);
    await expect(requestDeploymentTransaction(unknown, f.intent, f.services)).rejects.toThrow(/existing attempt/);
    expect(f.services.resolveWallet).not.toHaveBeenCalled(); expect(f.sends()).toHaveLength(0);
  });
  it("blocks a selected provider change during asynchronous estimation", async () => {
    const f = fixture(), original = f.rpc.request.getMockImplementation()!; let changed = false;
    f.rpc.request.mockImplementation(async request => { if (request.method === "eth_estimateGas") changed = true; return original(request); });
    f.wallet.assertCurrent.mockImplementation(async () => { if (changed) throw Error("Provider changed"); });
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services)).rejects.toThrow(/Provider changed/); expect(f.sends()).toHaveLength(0);
  });
  it("snapshots the caller's displayed intention and journal before awaiting", async () => {
    const f = fixture(), journal = JSON.parse(JSON.stringify(f.journal)) as DeploymentJournal;
    const intent = { ...f.intent };
    confirmation.mockImplementationOnce(async () => { intent.data = "0x00"; (journal.config.roles as { feeRecipient: Address }).feeRecipient = `0x${"34".repeat(20)}`; return { status: "verified", next: f.intent }; });
    await requestDeploymentTransaction(journal, intent, f.services);
    expect((f.sends()[0][0].params[0] as { data: string }).data).toBe(f.intent.data);
  });
  it("serializes concurrent clicks with the chain/account lock and never sends a second request", async () => {
    const f = fixture(); let locked = false; let unblock!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const original = f.wallet.request.getMockImplementation()!;
    f.wallet.request.mockImplementation(async request => { if (request.method === "eth_sendTransaction") await gate; return original(request); });
    f.services.lock = async (_name, action) => { if (locked) throw Error("Another tab"); locked = true; try { return await action(); } finally { locked = false; } };
    const first = requestDeploymentTransaction(f.journal, f.intent, f.services);
    await vi.waitFor(() => expect(f.sends()).toHaveLength(1));
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services)).rejects.toThrow(/Another tab/);
    unblock(); await first; expect(f.sends()).toHaveLength(1);
  });
  it.each(["no-hash", "error"])("retains a blocking attempt when the send result is %s", async kind => {
    const f = fixture(), original = f.wallet.request.getMockImplementation()!;
    f.wallet.request.mockImplementation(async request => { if (request.method === "eth_sendTransaction") { if (kind === "error") throw Error("Transport timeout after submission"); return undefined; } return original(request); });
    const result = await requestDeploymentTransaction(f.journal, f.intent, f.services);
    expect(result.status).toBe("unknown"); expect(pendingAttempt(result.journal)?.phase).toBe("unknown");
    await expect(requestDeploymentTransaction(result.journal, f.intent, f.services)).rejects.toThrow(/existing attempt/); expect(f.sends()).toHaveLength(1);
  });
  it("records a user rejection without automatically retrying", async () => {
    const f = fixture(), original = f.wallet.request.getMockImplementation()!;
    f.wallet.request.mockImplementation(async request => { if (request.method === "eth_sendTransaction") throw Object.assign(Error("Rejected"), { code: 4001 }); return original(request); });
    const result = await requestDeploymentTransaction(f.journal, f.intent, f.services);
    expect(result.status).toBe("rejected"); expect(result.journal.attempts[0].phase).toBe("rejected"); expect(f.sends()).toHaveLength(1);
  });
  it("preserves the returned hash and actual write-ahead if post-broadcast storage fails", async () => {
    const f = fixture(), original = f.storage.setItem.getMockImplementation()!;
    f.storage.setItem.mockImplementation((key, value) => { if (JSON.parse(value).attempts.at(-1)?.phase !== "dispatching") throw Error("Disk full after send"); original(key, value); });
    const result = await requestDeploymentTransaction(f.journal, f.intent, f.services);
    expect(result.status).toBe("unknown"); expect(result.hash).toBe(hash); expect(result.journal).toEqual(loadJournal(f.storage, f.config));
    expect(pendingAttempt(result.journal)?.phase).toBe("dispatching"); expect(f.sends()).toHaveLength(1);
  });
  it("does not send from an iframe", async () => {
    const f = fixture(); vi.stubGlobal("window", { self: {}, top: {} });
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services)).rejects.toThrow(/own browser tab/); expect(f.sends()).toHaveLength(0);
  });
});
describe("read-only setup preparation and recovery", () => {
  it("initializes from a checked account nonce without sending, and never overwrites an existing journal", async () => {
    const f = fixture(); f.values.clear();
    const initialized = await initializeDeployment(f.config, f.services); expect(initialized.startingNonce).toBe(37); expect(f.sends()).toHaveLength(0);
    const pending = updateAttempt(beginAttempt(initialized), "unknown", null); saveJournal(f.storage, pending);
    expect(await initializeDeployment(f.config, f.services)).toEqual(pending); expect(f.sends()).toHaveLength(0);
  });
  it("only advances a pending hash after complete read-only verification", async () => {
    const f = fixture(), pending = updateAttempt(beginAttempt(f.journal), "submitted", hash); saveJournal(f.storage, pending);
    const result = await verifyDeployment(pending, f.services);
    expect(confirmedHashes(result.journal)).toEqual([hash]); expect(pendingAttempt(result.journal)).toBeNull(); expect(f.services.resolveWallet).not.toHaveBeenCalled(); expect(f.sends()).toHaveLength(0);
    expect(confirmation.mock.calls[0][3]).toEqual([hash]);
  });
  it("leaves unknown attempts blocked until a proposed hash is verified, without signing", async () => {
    const f = fixture(), pending = updateAttempt(beginAttempt(f.journal), "unknown", null); saveJournal(f.storage, pending);
    await expect(verifyDeployment(pending, f.services)).rejects.toThrow(/unknown result/);
    confirmation.mockResolvedValueOnce({ status: "blocked", reason: "transaction" });
    await expect(verifyDeployment(pending, f.services, hash)).rejects.toThrow(/blocked/);
    expect(loadJournal(f.storage, f.config)).toEqual(pending);
    expect(confirmedHashes((await verifyDeployment(pending, f.services, hash)).journal)).toEqual([hash]); expect(f.sends()).toHaveLength(0);
  });
  it("provides an execution-only quote without connecting or sending", async () => {
    const f = fixture(), quote = await quoteExecutionFee(f.intent, f.rpc);
    expect(quote).toEqual({ gas: 120000n, maxFeePerGas: 21n, maxPriorityFeePerGas: 1n, maxExecutionFeeWei: 2520000n });
    expect(f.services.resolveWallet).not.toHaveBeenCalled(); expect(f.sends()).toHaveLength(0);
  });
  it("pins the public read endpoint and refuses send methods, malformed or mismatched RPC envelopes", async () => {
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => ({ ok: true, json: async () => ({ jsonrpc: "2.0", id: JSON.parse(String(init.body)).id, result: "0x25" }) }));
    vi.stubGlobal("fetch", fetcher); const rpc = createSetupReadRpc();
    expect(await rpc.request({ method: "eth_getTransactionCount", params: [account, "pending"] })).toBe("0x25");
    expect(fetcher.mock.calls[0][0]).toBe("https://sepolia.base.org");
    await expect(rpc.request({ method: "eth_sendTransaction", params: [] })).rejects.toThrow(/only permits/); expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce({ ok: true, json: async () => ({ jsonrpc: "2.0", id: -1, result: "0x25" }) });
    await expect(rpc.request({ method: "eth_chainId", params: [] })).rejects.toThrow(/could not verify/);
  });
});

describe("wallet pending nonce compatibility", () => {
  it.each([37, 37n])("accepts a matching numeric wallet nonce %s and sends only canonical hex", async walletNonce => {
    const f = fixture({ walletNonce });
    f.storage.setItem.mockClear();
    await checkWalletReads(f.journal, f.services);
    expect(f.storage.setItem).not.toHaveBeenCalled();
    expect(f.sends()).toHaveLength(0);
    const result = await requestDeploymentTransaction(f.journal, f.intent, f.services);
    expect(result.status).toBe("submitted");
    expect(f.sends()).toHaveLength(1);
    expect(f.sends()[0][0].params[0]).toMatchObject({ nonce: "0x25" });
    for (const client of [f.wallet, f.rpc]) {
      expect(client.request.mock.calls.filter(([r]) => r.method === "eth_getTransactionCount")).toHaveLength(2);
      expect(client.request).toHaveBeenCalledWith({ method: "eth_getTransactionCount", params: [account, "pending"] });
    }
  });
  it.each([
    { walletNonce: 38 }, { walletNonce: 36n }, { walletNonce: 37.5 }, { walletNonce: -1 }, { walletNonce: -1n },
    { walletNonce: Number.MAX_SAFE_INTEGER + 1 }, { walletNonce: 2n ** 53n }, { walletNonce: "37" },
    { walletNonce: 37, rpcNonce: 37 }, { walletNonce: 37n, rpcNonce: 37n }, { walletNonce: 37, rpcNonce: "0x26" },
    { walletNonce: null, reason: "null" }, { walletNonce: { value: "private detail" }, reason: "object" }
  ])("blocks invalid or conflicting pending nonces on both paths (case %#)", async input => {
    const f = fixture(input);
    f.storage.setItem.mockClear();
    for (const action of [() => checkWalletReads(f.journal, f.services), () => requestDeploymentTransaction(f.journal, f.intent, f.services)]) {
      if ("reason" in input) {
        await expect(action()).rejects.toMatchObject({
          message: "Wallet eth_getTransactionCount returned an invalid pending nonce (" + input.reason + "). No transaction was requested."
        });
      } else await expect(action()).rejects.toThrow();
    }
    expect(f.storage.setItem).not.toHaveBeenCalled();
    expect(f.sends()).toHaveLength(0);
  });
});

describe("read-only wallet diagnosis", () => {
  it("runs the preflight without a write or signature", async () => {
    const f = fixture();
    f.storage.setItem.mockClear();
    await checkWalletReads(f.journal, f.services);
    expect(f.wallet.request.mock.calls.map(([r]) => r.method)).toEqual([
      "eth_accounts", "eth_chainId", "eth_accounts", "eth_chainId", "eth_getTransactionCount"
    ]);
    expect(f.storage.setItem).not.toHaveBeenCalled();
  });
  it.each([
    ["Wallet", "eth_getTransactionCount", "0x025", "leading zero"],
    ["Wallet", "eth_chainId", 84532, "non-string"],
    ["Base RPC", "eth_getBalance", "private detail", "invalid hex"],
    ["Base RPC", "eth_gasPrice", null, "non-string"]
  ] as const)("identifies %s %s and keeps both paths closed", async (source, method, value, reason) => {
    const f = fixture();
    const client = source === "Wallet" ? f.wallet : f.rpc;
    const original = client.request.getMockImplementation()!;
    client.request.mockImplementation(async (r: { method: string; params?: readonly unknown[] }) =>
      r.method === method ? value : original({ ...r, params: r.params ?? [] } as { method: string; params: readonly unknown[] }));
    f.storage.setItem.mockClear();
    const message = source + " " + method + " returned an invalid quantity (" + reason + "). No transaction was requested.";
    await expect(checkWalletReads(f.journal, f.services)).rejects.toMatchObject({ message });
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services)).rejects.toMatchObject({ message });
    expect(f.sends()).toHaveLength(0);
    expect(f.storage.setItem).not.toHaveBeenCalled();
  });
  it("does not display raw provider errors", async () => {
    const f = fixture();
    f.wallet.request.mockRejectedValueOnce(new Error("private detail"));
    await expect(checkWalletReads(f.journal, f.services)).rejects.toThrow(/^Could not verify the selected wallet or checkpoint/);
    expect(f.sends()).toHaveLength(0);
  });
});

describe("five-wallet direct dispatch", () => {
  beforeEach(() => vi.stubEnv("BIDBACK_SETUP_SOURCE", sourceCommit));
  afterEach(() => vi.unstubAllEnvs());
  const quote = { gas: 120000n, maxFeePerGas: 21n, maxPriorityFeePerGas: 1n, maxExecutionFeeWei: 2520000n };
  const reviewed = { quote, scope: "core" as const };
  const target = `0x${"67".repeat(20)}` as Address;
  function step(index: number) {
    const nonce = 37 + index, pending = `0x${nonce.toString(16)}`;
    const f = fixture({ five: true, rpcNonce: pending, walletNonce: pending });
    const attempts = Array.from({ length: index }, (_, n) =>
      ({ index: n, phase: "confirmed", hash: `0x${(n + 1).toString(16).padStart(64, "0")}` }));
    const journal = parseJournal(JSON.stringify({ ...f.journal, revision: 3 * index, attempts }));
    saveJournal(f.storage, journal);
    const observations = confirmedHashes(journal).map((hash, n) => ({ transaction: { hash, from: account, nonce: 37 + n } }));
    const intent: UnsignedDeploymentIntent = index === 0 ? f.intent : {
      ...f.intent, index, nonce, kind: index === 16 ? "mint" : index === 15 ? "create" : "link",
      module: index >= 15 ? "LocalERC721" : "NFTVault", to: index === 15 ? null : target,
      stepId: `step-${index}`
    };
    confirmation.mockResolvedValue({ status: "verified", next: intent, observations });
    return { ...f, journal, intent, observations };
  }

  it("initializes once without an anchor and rechecks the full anchored history even when empty", async () => {
    const f = fixture({ five: true });
    f.values.clear();
    const initialized = await initializeDeployment(f.config, f.services);
    expect(initialized).toEqual(f.journal);
    expect(confirmation.mock.calls[0][4]).toEqual({ config: f.config, anchor: undefined });
    await verifyDeployment(initialized, f.services);
    expect(confirmation.mock.calls[1][4]).toEqual({ config: f.config, anchor: initialized.anchor });
    expect(f.sends()).toHaveLength(0);
  });
  it("refuses a mismatch between the approved commit and the setup build or wallet nonce", async () => {
    const f = fixture({ five: true, walletNonce: "0x26" });
    f.values.clear();
    await expect(initializeDeployment(f.config, f.services)).rejects.toThrow(/pending nonce/);
    const g = fixture({ five: true });
    vi.stubEnv("BIDBACK_SETUP_SOURCE", "0".repeat(40));
    await expect(requestDeploymentTransaction(g.journal, g.intent, g.services, reviewed)).rejects.toThrow(/verified/);
    expect(confirmation).not.toHaveBeenCalled();
    expect(g.sends()).toHaveLength(0);
  });
  it.each([0, 6, 15, 16])("binds the approval scope and sends exactly one reviewed operation at index %i", async index => {
    const f = step(index);
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services)).rejects.toThrow(/Review/);
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services,
      { quote, scope: index === 0 ? "test-nft" : "core" })).rejects.toThrow(/Review/);
    expect(f.services.resolveWallet).not.toHaveBeenCalled();
    const review = { quote, scope: approvalScope(index) };
    const submission = await requestDeploymentTransaction(f.journal, f.intent, f.services, review);
    expect(submission.status).toBe("submitted");
    expect(f.sends()).toHaveLength(1);
    expect(confirmation.mock.calls[0][3]).toEqual(confirmedHashes(f.journal));
    expect(confirmation.mock.calls[0][4]).toEqual({ config: f.config, anchor: f.journal.anchor });
    const tx = f.sends()[0][0].params[0];
    expect(tx).toMatchObject({ value: "0x0", chainId: "0x14a34", type: "0x2", data: f.intent.data,
      nonce: `0x${(37 + index).toString(16)}`, from: account });
    if (f.intent.to) expect(tx).toHaveProperty("to", target);
    else expect(tx).not.toHaveProperty("to");
    await expect(requestDeploymentTransaction(submission.journal, f.intent, f.services, review)).rejects.toThrow(/existing attempt/);
    expect(f.sends()).toHaveLength(1);
  });
  it.each(["eth_gasPrice", "eth_estimateGas", "eth_maxPriorityFeePerGas", "eth_getBalance"])("stops on rising costs or low reserve (%s)", async change => {
    const f = step(0), original = f.rpc.request.getMockImplementation()!;
    const changed: Record<string, string> = { eth_gasPrice: "0xb", eth_estimateGas: "0x186a1", eth_maxPriorityFeePerGas: "0x2", eth_getBalance: "0x300000" };
    f.rpc.request.mockImplementation(async request => request.method === change ? changed[change] : original(request));
    f.storage.setItem.mockClear();
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services, reviewed)).rejects.toThrow(/increased|twice/);
    expect(f.storage.setItem).not.toHaveBeenCalled();
    expect(f.sends()).toHaveLength(0);
  });
  it("rejects a relay even with the recorded hash and recovers a confirmed direct mint without a wallet", async () => {
    const f = step(16);
    const pending = updateAttempt(beginAttempt(f.journal), "submitted", hash);
    saveJournal(f.storage, pending);
    for (const from of [target, account]) {
      confirmation.mockResolvedValueOnce({ status: "verified", next: null, observations: [...f.observations,
        { transaction: { hash, from, nonce: 53 } }] });
      const result = verifyDeployment(pending, f.services);
      if (from === target) {
        await expect(result).rejects.toThrow(/blocked/);
        expect(loadJournal(f.storage, f.config)).toEqual(pending);
      } else expect(confirmedHashes((await result).journal)).toHaveLength(17);
    }
    expect(f.services.resolveWallet).not.toHaveBeenCalled();
  });
  it("blocks duplicate hashes and never suggests a previous transaction as recovery", async () => {
    const f = step(16), original = f.wallet.request.getMockImplementation()!;
    f.wallet.request.mockImplementation(async r => r.method === "eth_sendTransaction" ? confirmedHashes(f.journal)[0] : original(r));
    const review = { quote, scope: approvalScope(16) };
    const result = await requestDeploymentTransaction(f.journal, f.intent, f.services, review);
    expect(result.status).toBe("unknown");
    expect(result.hash).toBeUndefined();
    expect(pendingAttempt(result.journal)?.hash).toBeNull();
    await expect(requestDeploymentTransaction(result.journal, f.intent, f.services, review)).rejects.toThrow(/existing attempt/);
    expect(f.sends()).toHaveLength(1);
  });
  it.each(["second token", "rpc error", "malformed"])("stops a permissionless mint race after estimating fees (%s)", async mode => {
    const f = step(16), original = f.rpc.request.getMockImplementation()!;
    f.rpc.request.mockImplementation(async request => {
      if (request.method !== "eth_call") return original(request);
      if (mode === "rpc error") throw new Error("Untrusted RPC detail");
      return mode === "malformed" ? "0x1" : `0x${"2".padStart(64, "0")}`;
    });
    f.storage.setItem.mockClear();
    await expect(requestDeploymentTransaction(f.journal, f.intent, f.services,
      { quote, scope: approvalScope(16) })).rejects.toThrow(/pending mint could not confirm token #1/);
    const methods = f.rpc.request.mock.calls.map(([r]) => r.method);
    expect(methods.indexOf("eth_call")).toBeGreaterThan(methods.indexOf("eth_estimateGas"));
    expect(f.rpc.request).toHaveBeenCalledWith({ method: "eth_call", params: [
      { from: account, to: target, data: f.intent.data, value: "0x0" }, "pending"
    ] });
    expect(f.storage.setItem).not.toHaveBeenCalled();
    expect(f.sends()).toHaveLength(0);
  });
});
