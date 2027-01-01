// Deterministic direct EIP-1559 profile. No RPC, wallet, filesystem or signing authority.
import { encodeDeployData, encodeFunctionData, getAddress, getContractAddress, keccak256,
  padHex, parseAbi, toEventSelector, toHex, zeroAddress } from "viem";

export const coreModules = Object.freeze(["ParamsController", "NFTVault", "EscrowVault", "DistributionVault", "ReputationAdapter", "AuctionHouse"]);
export const smokeRuntime = "0xdb9bbcaedfc2819ecfade61a610e48a5576f5e63899c99eefcc6229c393a41bb";
const smokeCreation = "0x952afcfdc5fd10065b5d05c407bf9f0505e52ca1e149797f722ef29f48e483d5";
const smokeArgs = ["BidBack Base Sepolia Smoke NFT - No Value", "BB-SMOKE"];
const abi = parseAbi(["constructor(string,string)", "function mint(address)", "function setAuctionHouse(address)", "function transferOwnership(address)"]);
const event = (signature, indexed, data = "0x") => ({
  topics: [toEventSelector(signature), ...indexed.map(v => padHex(v.toLowerCase()))], data: data.toLowerCase()
});
const own = (from, to) => event("OwnershipTransferred(address,address)", [from, to]);
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const hash = value => typeof value === "string" && /^0x(?!0{64}$)[a-f0-9]{64}$/i.test(value);
function check(ok) { if (!ok) throw new Error("Unsupported five-wallet setup or transaction."); }
function quantity(value) {
  check(typeof value === "string" && /^0x(0|[a-fA-F1-9][a-fA-F0-9]*)$/.test(value));
  return BigInt(value);
}

export function smokeInput(artifact) {
  check(artifact.contract === "script/mocks/LocalERC721.sol:LocalERC721" && keccak256(artifact.creationBytecode) === smokeCreation);
  return encodeDeployData({ abi, bytecode: artifact.creationBytecode, args: smokeArgs });
}

export function walletSequence(config, startingNonce, artifacts, smoke) {
  check(config.version === 2 && config.chainId === 84532 && typeof config.sourceCommit === "string" &&
    /^(?!0{40}$)[a-f0-9]{40}$/.test(config.sourceCommit) && Number.isSafeInteger(startingNonce) && startingNonce >= 0 &&
    startingNonce <= Number.MAX_SAFE_INTEGER - 17);
  const { deployer: account, finalOwner, feeRecipient, seller, bidderA, bidderB } = config.roles;
  const roles = [account, seller, bidderA, bidderB, feeRecipient];
  check(account === finalOwner && roles.every(a => getAddress(a) === a && a !== zeroAddress));
  const created = [0, 1, 2, 3, 4, 5, 15].map(i => getContractAddress({ from: account, nonce: BigInt(startingNonce + i) }));
  check(new Set([...created, ...roles, zeroAddress]).size === 13);
  const [, nftVault, escrow, distribution, reputation, house, nft] = created;
  const steps = [];
  function add(module, kind, to, data, contractAddress, logs) {
    const index = steps.length;
    const intent = Object.freeze({ stepId: [index, kind, module].join(":"), index, kind, module,
      to, data, chainId: 84532, account, nonce: startingNonce + index, value: 0n });
    steps.push({ intent, contractAddress, logs });
  }
  for (const [i, name] of coreModules.entries()) {
    const artifact = artifacts.contracts[name];
    check(keccak256(artifact.creationBytecode) === artifact.creationBytecodeKeccak256);
    const args = i === 5 ? [account, ...created.slice(0, 5), feeRecipient] : [account];
    const logs = [own(zeroAddress, account)];
    if (i === 5) logs.push(event("ModulesUpdated(address,address,address,address)", [nftVault, escrow, distribution], padHex(reputation)));
    add(name, "create", null, encodeDeployData({ abi: artifact.constructorAbi, bytecode: artifact.creationBytecode, args }), created[i], logs);
  }
  for (const i of [1, 2, 3]) add(coreModules[i], "link", created[i],
    encodeFunctionData({ abi, functionName: "setAuctionHouse", args: [house] }), null, [event("AuctionHouseUpdated(address)", [house])]);
  for (const [i, name] of coreModules.entries()) add(name, "ownership", created[i],
    encodeFunctionData({ abi, functionName: "transferOwnership", args: [account] }), null, [own(account, account)]);
  add("LocalERC721", "create", null, smokeInput(smoke), nft, []);
  add("LocalERC721", "mint", nft, encodeFunctionData({ abi, functionName: "mint", args: [seller] }), null,
    [event("Transfer(address,address,uint256)", [zeroAddress, seller, toHex(1)])]);
  return steps;
}

// Raw RPC fields, before provider formatting can drop authorization lists or log metadata.
export function checkWalletRecord(step, requested, tx, receipt) {
  const { intent, contractAddress, logs } = step;
  const target = (a, b) => b === null ? a === null : same(a, b);
  check(hash(requested) && same(tx.hash, requested) && same(receipt.transactionHash, requested) &&
    hash(tx.blockHash) && same(tx.blockHash, receipt.blockHash) && quantity(tx.blockNumber) > 0n &&
    tx.blockNumber === receipt.blockNumber && quantity(tx.transactionIndex) <= BigInt(Number.MAX_SAFE_INTEGER) &&
    tx.transactionIndex === receipt.transactionIndex && quantity(tx.chainId) === 84532n &&
    quantity(tx.nonce) === BigInt(intent.nonce) && quantity(tx.value) === 0n && same(tx.input, intent.data) &&
    target(receipt.contractAddress, contractAddress) && quantity(receipt.status) === 1n && quantity(receipt.gasUsed) > 0n);
  for (const item of [tx, receipt]) check(quantity(item.type) === 2n && !("authorizationList" in item || "authorization_list" in item) &&
    same(item.from, intent.account) && target(item.to, intent.to));
  check(Array.isArray(receipt.logs) && receipt.logs.length === logs.length);
  for (const [i, expected] of logs.entries()) {
    const log = receipt.logs[i];
    check(log.removed === false && same(log.address, contractAddress ?? intent.to) && same(log.transactionHash, requested) &&
      same(log.blockHash, tx.blockHash) && log.blockNumber === tx.blockNumber && log.transactionIndex === tx.transactionIndex &&
      quantity(log.logIndex) <= BigInt(Number.MAX_SAFE_INTEGER) && (!i || quantity(log.logIndex) === quantity(receipt.logs[i - 1].logIndex) + 1n) &&
      same(log.data, expected.data) && Array.isArray(log.topics) && log.topics.length === expected.topics.length &&
      expected.topics.every((topic, j) => same(topic, log.topics[j])));
  }
}
