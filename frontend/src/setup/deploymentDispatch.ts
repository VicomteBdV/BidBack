import { type Hex } from "viem";
import { confirmFiveWalletSetup } from "@/lib/fiveWalletSetup";
import { confirmTestnetDeployment, type DeploymentReadClient, type DeploymentConfirmationResult } from "@/lib/testnetDeploymentConfirmation";
import { type UnsignedDeploymentIntent } from "@/lib/testnetDeploymentPlan";
import { approvalScope, assertCurrentJournal, beginAttempt, confirmedHashes, loadJournal, lockKey, newJournal, operationCount, pendingAttempt, saveJournal,
  updateAttempt, validHash, parseJournal, parseSetupConfig, type DeploymentJournal, type JournalLock, type JournalStorage, type SetupConfig } from "./deploymentSession";

export type SetupRpc = { request: (request: { method: string; params: readonly unknown[] }) => Promise<unknown> };
export type SelectedSetupWallet = SetupRpc & { assertCurrent: () => Promise<void> };
export type DeploymentServices = { rpc: SetupRpc; storage: JournalStorage; lock: JournalLock; resolveWallet: () => Promise<SelectedSetupWallet> };
export type DispatchResult = { status: "submitted" | "rejected" | "unknown"; journal: DeploymentJournal; hash?: Hex; message: string };
export type ExecutionQuote = Readonly<{ gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; maxExecutionFeeWei: bigint }>;
type TransactionReview = Readonly<{ quote: ExecutionQuote; scope: ReturnType<typeof approvalScope> }>;
export function createSetupReadRpc(): SetupRpc {
  const allowed = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getCode", "eth_call", "eth_getTransactionCount", "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_getBalance"]);
  let id = 0;
  return { async request({ method, params }) {
    if (!allowed.has(method)) throw new Error("This connection only permits setup verification reads.");
    const requestId = ++id, controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const response = await fetch("https://sepolia.base.org", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }), signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error();
      const value: unknown = await response.json();
      if (!value || typeof value !== "object" || (value as { id?: unknown }).id !== requestId ||
        (value as { jsonrpc?: unknown }).jsonrpc !== "2.0" || "error" in value || !("result" in value)) throw new Error();
      return (value as { result: unknown }).result;
    } catch { throw new Error("The Base Sepolia read connection could not verify this response. Nothing is retried automatically."); }
    finally { clearTimeout(timeout); }
  } };
}
class ReadFailure extends Error {}
type QuantityMethod = "eth_chainId" | "eth_getTransactionCount" | "eth_getBalance" |
  "eth_estimateGas" | "eth_gasPrice" | "eth_maxPriorityFeePerGas";

async function readQuantity(client: SetupRpc, source: "Wallet" | "Base RPC", method: QuantityMethod, params: readonly unknown[]): Promise<bigint> {
  const label = source + " " + method;
  let value: unknown;
  try { value = await client.request({ method, params }); }
  catch { throw new ReadFailure(label + " failed. No transaction was requested."); }
  // Only the wallet's pending nonce can arrive as a decoded integer.
  // Preflight still requires both sources to match the verified intent.
  if (source === "Wallet" && method === "eth_getTransactionCount" && params[1] === "pending" && typeof value !== "string") {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
    if (typeof value === "bigint" && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) return value;
    const kind = value === null ? "null" : typeof value;
    throw new ReadFailure(label + " returned an invalid pending nonce (" + kind + "). No transaction was requested.");
  }
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    const reason = typeof value !== "string" ? "non-string" : /^0x0[0-9a-fA-F]+$/.test(value) ? "leading zero" : "invalid hex";
    throw new ReadFailure(label + " returned an invalid quantity (" + reason + "). No transaction was requested.");
  }
  return BigInt(value);
}
const hex = (value: bigint | number): Hex => `0x${value.toString(16)}`;
function topLevel() { if (typeof window !== "undefined" && window.top !== window.self) throw new Error("Open setup directly in its own browser tab."); }
async function identity(wallet: SelectedSetupWallet, config: SetupConfig) {
  await wallet.assertCurrent();
  const accounts = await wallet.request({ method: "eth_accounts", params: [] });
  if (!Array.isArray(accounts) || typeof accounts[0] !== "string" || accounts[0].toLowerCase() !== config.roles.deployer.toLowerCase() ||
    await readQuantity(wallet, "Wallet", "eth_chainId", []) !== 84532n) throw new Error("The selected wallet or network changed. Reconnect the configured test account.");
}
export async function initializeDeployment(providedConfig: SetupConfig, services: DeploymentServices): Promise<DeploymentJournal> {
  const config = parseSetupConfig(providedConfig);
  topLevel();
  return services.lock(lockKey(config), async () => {
    const existing = loadJournal(services.storage, config); if (existing) return existing;
    const wallet = await services.resolveWallet(); await identity(wallet, config);
    const nonce = await readQuantity(services.rpc, "Base RPC", "eth_getTransactionCount", [config.roles.deployer, "pending"]);
    if (nonce > BigInt(Number.MAX_SAFE_INTEGER - operationCount(config))) throw new Error("The account nonce is unsupported.");
    if (config.version === 2 && await readQuantity(wallet, "Wallet", "eth_getTransactionCount", [config.roles.deployer, "pending"]) !== nonce)
      throw new Error("The wallet and Base Sepolia disagree on the pending nonce. Resolve pending transactions first.");
    const result = config.version === 2 ? await confirmFiveWalletSetup(services.rpc, config, Number(nonce), []) :
      await confirmTestnetDeployment(services.rpc as DeploymentReadClient,
      { chainId: config.chainId, roles: config.roles, startingNonce: Number(nonce) },
      { chainId: config.chainId, account: config.roles.deployer, nonce: Number(nonce) }, []);
    if (result.status !== "verified") throw new Error(`Initialization is blocked (${result.reason}). Nothing was sent.`);
    await identity(wallet, config);
    const journal = newJournal(config, Number(nonce), { number: hex(result.anchor.number), hash: result.anchor.hash });
    if (loadJournal(services.storage, config)) throw new Error("A checkpoint appeared during initialization. Reload it before continuing.");
    saveJournal(services.storage, journal); return journal;
  });
}
async function verification(journal: DeploymentJournal, rpc: SetupRpc, hashes = confirmedHashes(journal)): Promise<DeploymentConfirmationResult> {
  if (journal.config.version === 2) {
    const { config, startingNonce, anchor } = journal;
    const result = await confirmFiveWalletSetup(rpc, journal.config, startingNonce, hashes, anchor);
    if (result.status === "verified") {
      const { observations, next } = result;
      const sender = config.roles.deployer.toLowerCase();
      if (observations.length !== hashes.length || observations.some(({ transaction }, index) =>
        transaction.from.toLowerCase() !== sender || transaction.nonce !== startingNonce + index ||
        transaction.hash.toLowerCase() !== hashes[index].toLowerCase()) ||
        (next ? next.index !== hashes.length || next.account.toLowerCase() !== sender || next.nonce !== startingNonce + hashes.length
          : hashes.length !== operationCount(config))) return { status: "blocked", reason: "transaction" };
    }
    return result;
  }
  // Only direct transactions consume a deployer nonce. Reconcile this independent
  // reading with the proven direct prefix, the canonical anchor and a fresh pending read.
  const nonce = hashes.length <= 6 ? journal.startingNonce + hashes.length :
    Number(await readQuantity(rpc, "Base RPC", "eth_getTransactionCount", [journal.config.roles.deployer, "pending"]));
  return confirmTestnetDeployment(rpc as DeploymentReadClient,
    { chainId: journal.config.chainId, roles: journal.config.roles, startingNonce: journal.startingNonce },
    { chainId: journal.config.chainId, account: journal.config.roles.deployer, nonce }, hashes);
}
/** Reading or recovering a checkpoint cannot connect a wallet or request a signature. */
export async function verifyDeployment(providedJournal: DeploymentJournal, services: Pick<DeploymentServices, "rpc" | "storage" | "lock">, recoveryHash?: string) {
  const journal = parseJournal(JSON.stringify(providedJournal));
  topLevel();
  return services.lock(lockKey(journal.config), async () => {
    assertCurrentJournal(services.storage, journal);
    const attempt = pendingAttempt(journal);
    if (recoveryHash !== undefined && !attempt) throw new Error("There is no unresolved attempt to recover.");
    const candidate = recoveryHash === undefined ? attempt?.hash : recoveryHash;
    if (attempt && !validHash(candidate)) throw new Error("This attempt has an unknown result. Recover its transaction hash before continuing. Do not send it again.");
    const hashes = attempt ? [...confirmedHashes(journal), candidate as Hex] : confirmedHashes(journal);
    const result = await verification(journal, services.rpc, hashes);
    if (result.status !== "verified") throw new Error(`Verification is blocked (${result.reason}). Wait or recover the exact transaction. Verification never resends it.`);
    const last = result.observations.at(-1);
    if (attempt && last && last.transaction.from.toLowerCase() !== journal.config.roles.deployer.toLowerCase() &&
        (!attempt.hash || candidate?.toLowerCase() !== attempt.hash.toLowerCase())) {
      throw new Error("A relayed operation must match the saved transaction hash. Keep the existing checkpoint.");
    }
    assertCurrentJournal(services.storage, journal);
    const nextJournal = attempt ? updateAttempt(journal, "confirmed", candidate as Hex) : journal;
    if (attempt) saveJournal(services.storage, nextJournal);
    return { journal: nextJournal, result };
  });
}
function sameIntent(a: UnsignedDeploymentIntent, b: UnsignedDeploymentIntent) {
  return a.stepId === b.stepId && a.index === b.index && a.kind === b.kind && a.module === b.module && a.chainId === b.chainId &&
    a.account.toLowerCase() === b.account.toLowerCase() && a.nonce === b.nonce && a.value === b.value &&
    a.to?.toLowerCase() === b.to?.toLowerCase() && a.data.toLowerCase() === b.data.toLowerCase();
}
function transactionFields(intent: UnsignedDeploymentIntent) {
  return { from: intent.account, ...(intent.to === null ? {} : { to: intent.to }), data: intent.data,
    value: "0x0", type: "0x2", chainId: "0x14a34", nonce: hex(intent.nonce) };
}
export async function quoteExecutionFee(providedIntent: UnsignedDeploymentIntent, rpc: SetupRpc): Promise<ExecutionQuote> {
  const intent = Object.freeze({ ...providedIntent });
  if (intent.chainId !== 84532 || intent.value !== 0n) throw new Error("Only zero-value Base Sepolia setup operations are supported.");
  const gasEstimate = await readQuantity(rpc, "Base RPC", "eth_estimateGas", [transactionFields(intent)]);
  const gasPrice = await readQuantity(rpc, "Base RPC", "eth_gasPrice", []);
  const priority = await readQuantity(rpc, "Base RPC", "eth_maxPriorityFeePerGas", []);
  if (gasEstimate <= 0n || gasEstimate > 30_000_000n || gasPrice <= 0n || priority > gasPrice * 2n) throw new Error("The network fee estimate is unsupported. Nothing was sent.");
  const gas = (gasEstimate * 120n + 99n) / 100n, maxFeePerGas = gasPrice * 2n + priority;
  return Object.freeze({ gas, maxFeePerGas, maxPriorityFeePerGas: priority, maxExecutionFeeWei: gas * maxFeePerGas });
}
async function preflight(journal: DeploymentJournal, intent: UnsignedDeploymentIntent, services: DeploymentServices) {
  const wallet = await services.resolveWallet(); await identity(wallet, journal.config);
  const transaction = transactionFields(intent), quote = await quoteExecutionFee(intent, services.rpc);
  const balance = await readQuantity(services.rpc, "Base RPC", "eth_getBalance", [intent.account, "pending"]);
  if (journal.version === 2 && balance < 2n * quote.maxExecutionFeeWei)
    throw new ReadFailure("The test account needs at least twice the execution estimate. Also check Base data fees. No transaction was requested.");
  if (balance < quote.maxExecutionFeeWei) throw new ReadFailure("The test account does not cover the estimated execution gas. No transaction was requested.");
  await identity(wallet, journal.config);
  if (await readQuantity(services.rpc, "Base RPC", "eth_getTransactionCount", [intent.account, "pending"]) !== BigInt(intent.nonce) ||
    await readQuantity(wallet, "Wallet", "eth_getTransactionCount", [intent.account, "pending"]) !== BigInt(intent.nonce)) throw new ReadFailure("The pending nonce changed. Reload and verify this checkpoint. Nothing was sent.");
  if (journal.version === 2 && intent.index === 16) {
    // Permissionless minting can race the earlier block and gas estimate. This
    // last pending simulation cannot reserve token #1 during wallet approval.
    const stopped = new ReadFailure("The pending mint could not confirm token #1. Stop and keep this checkpoint. No transaction was requested.");
    if (intent.module !== "LocalERC721" || intent.kind !== "mint" || !intent.to) throw stopped;
    let result: unknown;
    try {
      result = await services.rpc.request({ method: "eth_call", params: [
        { from: intent.account, to: intent.to, data: intent.data, value: "0x0" }, "pending"
      ] });
    } catch { throw stopped; }
    if (result !== `0x${"1".padStart(64, "0")}`) throw stopped;
  }
  await wallet.assertCurrent();
  topLevel(); assertCurrentJournal(services.storage, journal);
  return { wallet, transaction, quote };
}

/** Exercise the same reads without creating an attempt or exposing a send path. */
export async function checkWalletReads(provided: DeploymentJournal, services: DeploymentServices): Promise<void> {
  const journal = parseJournal(JSON.stringify(provided));
  topLevel();
  await services.lock(lockKey(journal.config), async () => {
    assertCurrentJournal(services.storage, journal);
    if (pendingAttempt(journal)) throw new Error("Resolve the existing attempt first.");
    const result = await verification(journal, services.rpc);
    if (result.status !== "verified" || !result.next) throw new Error("Verify the checkpoint before checking the wallet.");
    try {
      await preflight(journal, result.next, services);
    } catch (error) {
      if (error instanceof ReadFailure) throw error;
      throw new Error("Could not verify the selected wallet or checkpoint. No transaction was requested.");
    }
  });
}

/** One explicit UI action, one possible type-2 transaction request, with a write-ahead checkpoint. */
export async function requestDeploymentTransaction(providedJournal: DeploymentJournal, providedDisplayed: UnsignedDeploymentIntent,
  services: DeploymentServices, review?: TransactionReview): Promise<DispatchResult> {
  const journal = parseJournal(JSON.stringify(providedJournal)), displayed = Object.freeze({ ...providedDisplayed });
  const ceiling = review && Object.freeze({ ...review.quote });
  if ((journal.version === 2 || review) && (review?.scope !== approvalScope(displayed.index) || !ceiling ||
    typeof ceiling.gas !== "bigint" || typeof ceiling.maxFeePerGas !== "bigint" || typeof ceiling.maxPriorityFeePerGas !== "bigint" ||
    ceiling.maxExecutionFeeWei !== ceiling.gas * ceiling.maxFeePerGas))
    throw new Error("Review the current operation and its fees before continuing.");
  topLevel();
  return services.lock(lockKey(journal.config), async () => {
    assertCurrentJournal(services.storage, journal);
    if (pendingAttempt(journal)) throw new Error("Resolve the existing attempt first. Nothing was sent.");
    const result = await verification(journal, services.rpc);
    if (result.status !== "verified" || !result.next || !sameIntent(result.next, displayed)) throw new Error("The displayed operation could not be verified again. Nothing was sent.");
    const { wallet, transaction, quote } = await preflight(journal, result.next, services);
    if (ceiling && (quote.gas > ceiling.gas || quote.maxFeePerGas > ceiling.maxFeePerGas ||
      quote.maxPriorityFeePerGas > ceiling.maxPriorityFeePerGas || quote.maxExecutionFeeWei > ceiling.maxExecutionFeeWei))
      throw new Error("The gas or fee estimate increased. Verify again and review the new estimate. Nothing was sent.");
    const written = beginAttempt(journal); saveJournal(services.storage, written);
    let returnedHash: Hex | undefined;
    try {
      const hash = await wallet.request({ method: "eth_sendTransaction", params: [{ ...transaction, gas: hex(quote.gas), maxFeePerGas: hex(quote.maxFeePerGas), maxPriorityFeePerGas: hex(quote.maxPriorityFeePerGas) }] });
      if (!validHash(hash)) throw new Error("Missing transaction hash");
      returnedHash = hash;
      assertCurrentJournal(services.storage, written);
      const submitted = updateAttempt(written, "submitted", hash); saveJournal(services.storage, submitted);
      return { status: "submitted", journal: submitted, hash, message: "Submitted. Verify the transaction before the next operation." };
    } catch (error) {
      // The hash must remain visible even if storage fails after an actual broadcast.
      const rejected = !returnedHash && !!error && typeof error === "object" && (error as { code?: unknown }).code === 4001;
      const duplicate = returnedHash && confirmedHashes(written).some(hash => hash.toLowerCase() === returnedHash!.toLowerCase());
      const next = updateAttempt(written, rejected ? "rejected" : "unknown", duplicate ? null : returnedHash ?? null);
      let retained = next;
      try { assertCurrentJournal(services.storage, written); saveJournal(services.storage, next); } catch {
        // Recover the actual durable authority; never expose a newer in-memory revision as stored.
        try {
          const current = loadJournal(services.storage, journal.config);
          retained = current && pendingAttempt(current) ? current : written;
        } catch { retained = written; }
      }
      const recordedRejection = rejected && retained.attempts.at(-1)?.phase === "rejected";
      return { status: recordedRejection ? "rejected" : "unknown", journal: retained, ...(returnedHash && !duplicate ? { hash: returnedHash } : {}), message: recordedRejection
        ? "Rejected in the wallet. The rejection is recorded. Verify again before a new request."
        : "The result is uncertain. Keep this checkpoint and any displayed hash. Do not request this operation again. Recover and verify it first." };
    }
  });
}
