import { concatHex, encodeAbiParameters, hashStruct, keccak256, padHex, parseAbiParameters, recoverTypedDataAddress,
  slice, toEventSelector, toFunctionSelector, toHex, zeroHash, type Address, type Hex } from "viem";
import type { DeploymentObservation, UnsignedDeploymentIntent } from "./testnetDeploymentPlan";

// Read-only recovery profile for a single already-mined Base Sepolia redemption.
// No signing, permission creation, relay submission or account upgrade API.
const manager = "0xdb9b1e94b5b69df7e401ddbede43491141047db3";
const implementation = "0x63c0c19a282a1b52b07dd5a65b58948a07dae32b";
const uses = "0x04658b29f6b82ed55274221a06fc97d318e25416";
const expiry = "0x1046bb45c8d673d4ea75321280db34899413c069";
const redeemer = "0xe144b0b2618071b4e56f746313528a669c7e65c5";
const exactCall = "0x146713078d39ecc1f5338309c28405ccf85abfbb";
const runtimes: readonly [Address, Hex][] = [
  [manager, "0xa6f025f7bb23ddc0e2546eec56400672c3dfac88c12963bfeb2b5e1121aeee4a"],
  [implementation, "0x83805f9ac7395294043b10c3b7c1839b7e4582a3e693028c36df84978b09d4e2"],
  [uses, "0x3a07a1b31d8f8f29cde4260f88fc5011e003e4bdbd519c8274fc7092d2356468"],
  [expiry, "0x1da353833766081398664c131a50988f6f7190d6a1a974f497607b974705900c"],
  [redeemer, "0x0acea3889e6bab48774ee99ed9ada1b91875bde5a15976330063e91998e84228"],
  [exactCall, "0xd695eefffb5a4da6d7db7dbae12d3a85dff43d9b274b1217ad1498d73539dc5e"]
];
const domain = { name: "DelegationManager", version: "1", chainId: 84532, verifyingContract: manager } as const;
const types = {
  Delegation: [{ name: "delegate", type: "address" }, { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" }, { name: "caveats", type: "Caveat[]" }, { name: "salt", type: "uint256" }],
  Caveat: [{ name: "enforcer", type: "address" }, { name: "terms", type: "bytes" }]
} as const;
const tuple = "(address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature)";
const selector = toFunctionSelector("redeemDelegations(bytes[],bytes32[],bytes[])");
const redeemed = toEventSelector("RedeemedDelegation(address,address,(address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))");
const one = toHex(1, { size: 32 });
const same = (value: unknown, expected: Hex) => typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
type Tx = DeploymentObservation["transaction"];

// Only four variable regions in this exact ABI profile. Re-encode every byte instead of
// allocating dynamic arrays based on offsets or lengths supplied by the RPC.
export function relayEnvelope(tx: Tx, intent: UnsignedDeploymentIntent) {
  if (intent.kind === "create" || !intent.to || intent.chainId !== 84532 || tx.chainId !== 84532 || tx.value !== 0n ||
      !same(tx.to, manager) || same(tx.from, intent.account) || tx.input.length !== 2 + 2 * (4 + 59 * 32)) return null;
  const field = (word: number, bytes = 32) => slice(tx.input, 4 + 32 * word, 4 + 32 * word + bytes);
  // The signed terms pack three addresses. Preserve their order for signature and log checks.
  const redeemers = field(36, 60);
  if (![0, 20, 40].some(offset => same(slice(redeemers, offset, offset + 20), tx.from))) return null;
  const execution = concatHex([intent.to, zeroHash, intent.data]);
  const caveat = (enforcer: Address, terms: Hex) => ({ enforcer, terms, args: "0x" as const });
  const permission = {
    delegate: "0x0000000000000000000000000000000000000a11", delegator: intent.account,
    authority: toHex((1n << 256n) - 1n, { size: 32 }), salt: BigInt(field(13)),
    caveats: [caveat(uses, one), caveat(expiry, field(30)), caveat(redeemer, redeemers),
      caveat(exactCall, execution)], signature: field(48, 65)
  } as const;
  const context = encodeAbiParameters(parseAbiParameters(`${tuple}[]`), [[permission]]);
  const payload = encodeAbiParameters(parseAbiParameters("bytes[],bytes32[],bytes[]"), [[context], [zeroHash], [execution]]);
  if (!same(tx.input, concatHex([selector, payload]))) return null;
  return permission;
}

type ReadCode = (address: Address, block: Hex) => Promise<unknown>;
export async function verifyRelay(observed: DeploymentObservation, intent: UnsignedDeploymentIntent,
  rawLogs: unknown, previousBlock: Hex, anchor: Hex, readCode: ReadCode): Promise<boolean> {
  const tx = observed.transaction;
  const permission = relayEnvelope(tx, intent);
  if (!permission || !intent.to || !Array.isArray(rawLogs) || rawLogs.length !== 3) return false;
  const matches = (index: number, address: Address, topics: Hex[], data: Hex) => {
    const log = rawLogs[index];
    return log && log.removed === false && same(log.address, address) && same(log.transactionHash, tx.hash) &&
      same(log.blockHash, tx.blockHash) && log.blockNumber === toHex(tx.blockNumber) && log.transactionIndex === toHex(tx.transactionIndex) &&
      typeof log.logIndex === "string" && /^0x(0|[1-9a-f][0-9a-f]*)$/.test(log.logIndex) &&
      BigInt(log.logIndex) === BigInt(rawLogs[0].logIndex) + BigInt(index) && same(log.data, data) &&
      Array.isArray(log.topics) && log.topics.length === topics.length && topics.every((topic, i) => same(log.topics[i], topic));
  };
  const id = hashStruct({ types, primaryType: "Delegation", data: permission });
  const target = slice(intent.data, 4);
  const event = intent.kind === "link" ? [toEventSelector("AuctionHouseUpdated(address)"), target] :
    [toEventSelector("OwnershipTransferred(address,address)"), padHex(intent.account), target];
  if (!matches(0, uses, ["0x449da07f2c06c9d1a6b19d2454ffe749e8cf991d22f686e076a1a4844c5ff370", padHex(manager), padHex(tx.from), id], concatHex([one, one])) ||
      !matches(1, intent.to, event, "0x") ||
      !matches(2, manager, [redeemed, padHex(intent.account), padHex(tx.from)], encodeAbiParameters(parseAbiParameters(tuple), [permission]))) return false;
  const signer = await recoverTypedDataAddress({ domain, types, primaryType: "Delegation", message: permission, signature: permission.signature });
  if (!same(signer, intent.account)) return false;
  for (const block of [previousBlock, tx.blockHash, anchor]) {
    if (!same(await readCode(intent.account, block), concatHex(["0xef0100", implementation]))) return false;
  }
  for (const [address, digest] of runtimes) {
    const code = await readCode(address, tx.blockHash);
    if (typeof code !== "string" || !/^0x([0-9a-f]{2})+$/i.test(code) || keccak256(code as Hex) !== digest) return false;
  }
  return true;
}
