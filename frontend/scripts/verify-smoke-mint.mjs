#!/usr/bin/env node

import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { smokeInput, smokeRuntime } from "../src/lib/walletSequence.mjs";
import { getContractAddress, keccak256, padHex, parseAbi, toEventSelector, toHex } from "viem";
import { calldata } from "./collect-base-sepolia-evidence.mjs";
import {
  ZERO_ADDRESS, exactKeys, loadSession, publicBlock, readOnlyClient, validateSession, verifyFreshDeployment
} from "./verify-base-sepolia-lifecycle.mjs";

const abi = parseAbi(["function nextTokenId() view returns (uint256)", "function ownerOf(uint256) view returns (address)", "function getApproved(uint256) view returns (address)",
  "function isApprovedForAll(address,address) view returns (bool)"]);
const creationInput = smokeInput(JSON.parse(readFileSync(new URL("../src/contracts/smokeNftArtifact.json", import.meta.url), "utf8")));
const lower = (value) => value.toLowerCase();
const hash = (value) => typeof value === "string" && /^0x(?!0{64}$)[a-f0-9]{64}$/i.test(value);
const hex = (value) => typeof value === "string" && /^0x(?:[a-f0-9]{2})+$/i.test(value);
function check(condition) { if (!condition) throw new Error("Smoke NFT preparation mismatch."); }

// Supplement the twelve-hash collector. A mined CREATE does not prove that the separate mint succeeded.
export async function verifySmokeMint(client, { session, manifest, provenance }, creationHash, mintHash, atBlock) {
  const { schemaVersion, runId, sourceCommit, profile, chainId, auctionId, roles, nft } = validateSession(session);
  check(schemaVersion === 2 && nft.tokenId === "1" && /^[a-f0-9]{64}$/.test(provenance.checksum));
  check(hash(creationHash) && hash(mintHash) && lower(creationHash) !== lower(mintHash));
  check(![...Object.values(roles), ...Object.values(manifest.contracts)].map(lower).includes(lower(nft.address)));
  const fresh = await verifyFreshDeployment(client, manifest, roles, atBlock);
  check(fresh.nextAuctionId === auctionId);

  async function confirmed(txHash, create) {
    const tx = await client.getTransaction({ hash: txHash });
    const receipt = await client.getTransactionReceipt({ hash: txHash });
    const { blockNumber, transactionIndex } = receipt;
    check(typeof blockNumber === "bigint" && blockNumber > 0n && blockNumber <= BigInt(fresh.block.number));
    const block = await client.getBlock({ blockNumber });
    check(block.number === blockNumber && hash(block.hash) && Number.isSafeInteger(transactionIndex) && transactionIndex >= 0);
    check(Array.isArray(block.transactions) && lower(block.transactions[transactionIndex]) === txHash && tx.transactionIndex === transactionIndex &&
      tx.blockNumber === blockNumber && lower(tx.blockHash) === lower(block.hash) && lower(receipt.blockHash) === lower(block.hash));
    check(["legacy", "eip2930", "eip1559"].includes(tx.type) && receipt.type === tx.type &&
      [tx, receipt].every((item) => !("authorizationList" in item || "authorization_list" in item)));
    check(lower(tx.hash) === txHash && lower(receipt.transactionHash) === txHash && receipt.status === "success" &&
      tx.chainId === chainId && tx.value === 0n && Number.isSafeInteger(tx.nonce) && tx.nonce >= 0 &&
      [tx.from, receipt.from].every((from) => lower(from) === lower(roles.owner)));
    check(typeof receipt.gasUsed === "bigint" && receipt.gasUsed > 0n && hex(tx.input) && Array.isArray(receipt.logs));
    if (create) {
      check(tx.to === null && receipt.to === null && lower(receipt.contractAddress) === lower(nft.address) &&
        getContractAddress({ from: roles.owner, nonce: BigInt(tx.nonce) }) === nft.address &&
        lower(tx.input) === creationInput && receipt.logs.length === 0);
    } else {
      check(receipt.contractAddress === null && [tx.to, receipt.to].every((to) => lower(to) === lower(nft.address)) &&
        lower(tx.input) === calldata("mint(address)", ["address"], [roles.seller]));
      const topics = [toEventSelector("Transfer(address,address,uint256)"), padHex(ZERO_ADDRESS), padHex(lower(roles.seller)),
        toHex(1n, { size: 32 })];
      const [log] = receipt.logs;
      check(receipt.logs.length === 1 && lower(log.address) === lower(nft.address) && log.data === "0x" && log.removed === false &&
        Number.isSafeInteger(log.logIndex) && log.logIndex >= 0 && log.transactionIndex === transactionIndex &&
        lower(log.transactionHash) === txHash && log.blockNumber === blockNumber && lower(log.blockHash) === lower(block.hash) &&
        Array.isArray(log.topics) && log.topics.length === topics.length && topics.every((topic, index) => lower(log.topics[index]) === topic));
    }
    return { hash: txHash, block: publicBlock(block), transactionIndex, nonce: tx.nonce,
      inputKeccak256: keccak256(tx.input), gasUsed: receipt.gasUsed.toString() };
  }

  const creation = await confirmed(lower(creationHash), true);
  const mint = await confirmed(lower(mintHash), false);
  check(creation.nonce < mint.nonce && (BigInt(creation.block.number) < BigInt(mint.block.number) ||
    (creation.block.number === mint.block.number && creation.block.hash === mint.block.hash && creation.transactionIndex < mint.transactionIndex)));
  const code = await client.getBytecode({ address: nft.address, blockNumber: BigInt(creation.block.number) });
  check(hex(code) && keccak256(code) === smokeRuntime);
  check(await client.readContract({ address: nft.address, abi, functionName: "nextTokenId", blockNumber: BigInt(creation.block.number) }) === 1n);
  for (const block of [mint.block, fresh.block]) {
    const request = { address: nft.address, blockNumber: BigInt(block.number), abi, args: [1n] };
    check(await client.getBytecode({ address: nft.address, blockNumber: request.blockNumber }) === code);
    check(await client.readContract({ address: nft.address, abi, functionName: "nextTokenId", blockNumber: request.blockNumber }) === 2n);
    check(lower(await client.readContract({ ...request, functionName: "ownerOf" })) === lower(roles.seller));
    check(await client.readContract({ ...request, functionName: "getApproved" }) === ZERO_ADDRESS);
    check(await client.readContract({ ...request, functionName: "isApprovedForAll",
      args: [roles.seller, manifest.contracts.nftVault] }) === false);
  }
  for (const block of [creation.block, mint.block, fresh.block]) {
    const recheck = await client.getBlock({ blockNumber: BigInt(block.number) });
    check(recheck.number === BigInt(block.number) && lower(recheck.hash) === block.hash);
  }
  check(await client.getChainId() === chainId);
  return { check: "smoke-mint-before-t1", schemaVersion, runId, sourceCommit, profile, chainId, auctionId, roles, nft,
    manifestChecksum: provenance.checksum, creation, mint, checkedAt: fresh.block,
    runtimeKeccak256: keccak256(code), sourceVerification: "pending-not-evidenced" };
}

async function main(argv) {
  const args = Object.create(null);
  for (let i = 0; i < argv.length; i += 2) {
    check(argv[i].startsWith("--") && argv[i + 1] && !Object.hasOwn(args, argv[i]));
    args[argv[i]] = argv[i + 1];
  }
  exactKeys(args, ["--rpc-url", "--session", "--creation-hash", "--mint-hash"]);
  const client = readOnlyClient(args["--rpc-url"]);
  const result = await verifySmokeMint(client, await loadSession(args["--session"], client),
    args["--creation-hash"], args["--mint-hash"]);
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error("[FAIL] Check session, chain, CREATE and mint receipts, blocks and NFT state. Stop before T1.");
    process.exitCode = 1;
  });
}
