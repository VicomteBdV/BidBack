#!/usr/bin/env node
// Private, create-only import. Never writes to the app, the Foundry archive or a wallet.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { keccak256, sha256, toHex } from "viem";
import { checkWalletRecord, coreModules, walletSequence, smokeRuntime } from "../src/lib/walletSequence.mjs";
import { AMOUNT_RANK_PROFILE, AMOUNT_RANK_IDENTITY } from "./local-lifecycle-core.mjs";
import { assertExternalPreflightOutput, assertSessionSource, exactKeys, publicBlock, readOnlyClient,
  validateSession, verifyFreshDeployment, writeSnapshot } from "./verify-base-sepolia-lifecycle.mjs";
import { verifySmokeMint } from "./verify-smoke-mint.mjs";

const artifact = name => JSON.parse(readFileSync(new URL("../src/contracts/" + name + ".json", import.meta.url), "utf8"));
const core = artifact("testnetDeploymentArtifacts"), smoke = artifact("smokeNftArtifact");
const keys = ["paramsController", "nftVault", "escrowVault", "distributionVault", "reputationAdapter", "auctionHouse"];
const json = value => JSON.stringify(value, null, 2) + "\n";
const digest = value => createHash("sha256").update(json(value)).digest("hex");
const hash = value => typeof value === "string" && /^0x(?!0{64}$)[a-f0-9]{64}$/i.test(value);
function check(ok) { if (!ok) throw new Error("Unverified wallet deployment. Stop and keep the original checkpoint."); }

function confirmed(journal, count) {
  exactKeys(journal, ["version", "profile", "config", "startingNonce", "anchor", "revision", "attempts"]);
  exactKeys(journal.config, ["version", "chainId", "sourceCommit", "roles"]);
  exactKeys(journal.config.roles, ["deployer", "finalOwner", "feeRecipient", "seller", "bidderA", "bidderB"]);
  exactKeys(journal.anchor, ["number", "hash"]);
  check(journal.version === 2 && journal.profile === "amount-rank-v1:five-wallet-v2" &&
    Number.isSafeInteger(journal.revision) && journal.revision >= 0 && hash(journal.anchor.hash) &&
    typeof journal.anchor.number === "string" && /^0x(0|[a-fA-F1-9][a-fA-F0-9]*)$/.test(journal.anchor.number) &&
    Array.isArray(journal.attempts) && journal.attempts.length <= 128);
  const hashes = [];
  for (const attempt of journal.attempts) {
    exactKeys(attempt, ["index", "phase", "hash"]);
    check(attempt.index === hashes.length && attempt.index < 17);
    if (attempt.phase === "rejected" && attempt.hash === null) continue;
    check(hashes.length < count && attempt.phase === "confirmed" && hash(attempt.hash));
    hashes.push(attempt.hash.toLowerCase());
  }
  check(hashes.length === count && new Set(hashes).size === count);
  return hashes;
}

async function canonical(client, number, expectedHash, index, txHash) {
  const block = await client.getBlock({ blockNumber: number });
  check(block.number === number && hash(block.hash) && block.hash.toLowerCase() === expectedHash.toLowerCase());
  if (txHash) check(Array.isArray(block.transactions) && block.transactions[index].toLowerCase() === txHash &&
    block.transactions.filter(item => item.toLowerCase() === txHash).length === 1);
  return publicBlock(block);
}

export async function recheckWalletBlocks(client, proof) {
  for (const record of proof) {
    await canonical(client, BigInt(record.block.number), record.block.hash, record.transactionIndex, record.hash);
  }
  check(await client.getChainId() === 84532);
}

// Rebuild every call from approved artifacts, role configuration and nonce.
// No deployed address or execution result is accepted from a checkpoint.
export async function verifyWalletJournal(client, journal, expectedConfig, runId, historical = false) {
  const count = runId === undefined ? 15 : 17;
  const hashes = confirmed(journal, count);
  check(isDeepStrictEqual(expectedConfig, journal.config) && (!historical || count === 17));
  const { config, startingNonce, anchor } = journal;
  const steps = walletSequence(config, startingNonce, core, smoke);
  const { deployer: owner, seller, bidderA, bidderB, feeRecipient } = config.roles;
  const roles = { owner, seller, feeRecipient, bidderA, bidderB };
  const contracts = Object.fromEntries(keys.map((key, i) => [key, steps[i].contractAddress]));
  check(await client.getChainId() === 84532);
  const tip = publicBlock(await client.getBlock({ blockTag: "latest" }));
  let height = BigInt(anchor.number);
  const initial = await canonical(client, height, anchor.hash);
  const nonce = async block => client.request({ method: "eth_getTransactionCount", params: [owner, block] });
  check(await nonce(toHex(height)) === toHex(startingNonce));
  const records = [];
  for (const [i, id] of hashes.entries()) {
    const tx = await client.request({ method: "eth_getTransactionByHash", params: [id] });
    const receipt = await client.request({ method: "eth_getTransactionReceipt", params: [id] });
    checkWalletRecord(steps[i], id, tx, receipt);
    const number = BigInt(tx.blockNumber), transactionIndex = Number(tx.transactionIndex);
    check(number > height && number < BigInt(tip.number));
    const block = await canonical(client, number, tx.blockHash, transactionIndex, id);
    height = number;
    const { intent, contractAddress } = steps[i];
    if (contractAddress) {
      const code = await client.getBytecode({ address: contractAddress, blockNumber: number });
      check(code && (i === 15 ? keccak256(code) === smokeRuntime :
        sha256(code) === "0x" + core.contracts[coreModules[i]].runtimeTemplateSha256));
    }
    records.push({ step: intent.stepId, hash: id, block, transactionIndex, nonce: intent.nonce, from: owner, to: intent.to,
      contractAddress, value: "0", inputKeccak256: keccak256(intent.data), gasUsed: BigInt(receipt.gasUsed).toString() });
  }
  const lastCore = records[14].block;
  for (const [i, address] of Object.values(contracts).entries()) {
    const code = await client.getBytecode({ address, blockNumber: BigInt(tip.number) });
    check(code && sha256(code) === "0x" + core.contracts[coreModules[i]].runtimeTemplateSha256);
  }
  for (const address of Object.values(roles)) {
    check(await client.request({ method: "eth_getCode", params: [address, toHex(BigInt(tip.number))] }) === "0x");
  }
  const proof = { origin: "wallet-extension-v2", chainId: 84532, profile: AMOUNT_RANK_PROFILE,
    sourceCommit: config.sourceCommit, artifactSource: core.sourceCommit, artifactTree: core.sourceTree,
    compiler: core.compiler, artifactsSha256: digest(core), roles, startingNonce, initial, transactions: records.slice(0, 15) };
  const manifest = { chainId: 84532, generatedAt: lastCore.timestampUtc, source: "wallet-extension-v2:" + digest(proof), contracts };
  const checksum = digest(manifest);
  const provenance = { path: "wallet-" + checksum + ".json", generatedAt: manifest.generatedAt,
    source: manifest.source, checksumAlgorithm: "sha256", checksum };
  const preflight = await verifyFreshDeployment(client, manifest, roles, BigInt(lastCore.number));
  const bundle = { manifest, provenance, proof, preflight };
  if (count === 17) {
    bundle.session = validateSession({ schemaVersion: 2, runId, sourceCommit: config.sourceCommit, chainId: 84532,
      profile: AMOUNT_RANK_PROFILE, expectedFormula: AMOUNT_RANK_IDENTITY, auctionId: "1",
      roles, nft: { address: steps[15].contractAddress, tokenId: "1" }, manifest: provenance.path });
    bundle.mint = await verifySmokeMint(client, bundle, hashes[15], hashes[16], historical ? height : undefined);
    check(bundle.mint.creation.block.hash === records[15].block.hash && bundle.mint.mint.block.hash === records[16].block.hash);
  } else {
    bundle.current = await verifyFreshDeployment(client, manifest, roles);
  }
  await recheckWalletBlocks(client, [{ block: initial }, ...records, { block: tip }]);
  if (!historical) check(await nonce("pending") === toHex(startingNonce + count));
  return bundle;
}

export function assertWalletBinding({ session, proof, manifest, provenance, mint }) {
  const checksum = digest(manifest);
  check(manifest.source === "wallet-extension-v2:" + digest(proof) && proof.origin === "wallet-extension-v2" &&
    provenance.source === manifest.source && provenance.checksum === checksum && session.manifest === "wallet-" + checksum + ".json" &&
    mint.sourceCommit === session.sourceCommit && mint.runId === session.runId && mint.manifestChecksum === checksum &&
    isDeepStrictEqual(mint.roles, session.roles) && isDeepStrictEqual(mint.nft, session.nft));
}

async function privateRead(filename) {
  const file = path.resolve(filename);
  await assertExternalPreflightOutput(file);
  check(path.relative(file, await realpath(file)) === "");
  const info = await stat(file);
  check(info.isFile() && info.size <= 100000);
  return readFile(file, "utf8");
}

export async function importWalletSession(client, session, filename) {
  const dir = path.dirname(path.resolve(filename));
  const bytes = await privateRead(path.join(dir, session.manifest));
  const journal = JSON.parse(await privateRead(path.join(dir, "wallet-setup.json")));
  const { owner, seller, feeRecipient, bidderA, bidderB } = session.roles;
  const expected = { version: 2, chainId: 84532, sourceCommit: session.sourceCommit,
    roles: { deployer: owner, finalOwner: owner, feeRecipient, seller, bidderA, bidderB } };
  const bundle = await verifyWalletJournal(client, journal, expected, session.runId, true);
  check(bytes === json(bundle.manifest) && isDeepStrictEqual(bundle.session, session));
  return bundle;
}

async function main(argv) {
  const args = Object.create(null);
  for (let i = 0; i < argv.length; i += 2) {
    check(argv[i].startsWith("--") && argv[i + 1] && !Object.hasOwn(args, argv[i]));
    args[argv[i]] = argv[i + 1];
  }
  exactKeys(args, ["--rpc-url", "--config", "--journal", "--output", ...(args["--run-id"] ? ["--run-id", "--manifest"] : [])]);
  const dir = path.resolve(args["--output"]);
  await assertExternalPreflightOutput(dir);
  const config = JSON.parse(await privateRead(args["--config"]));
  assertSessionSource(config);
  const journal = JSON.parse(await privateRead(args["--journal"]));
  const result = await verifyWalletJournal(readOnlyClient(args["--rpc-url"]), journal, config, args["--run-id"]);
  if (result.session) check(await privateRead(args["--manifest"]) === json(result.manifest));
  assertSessionSource(config);
  await mkdir(dir, { mode: 0o700 });
  const save = (name, value) => writeSnapshot(path.join(dir, name), value);
  await save("wallet-setup.json", journal);
  await save("deployment-proof.json", result.proof);
  await save("preflight.json", result.current ?? result.preflight);
  await save(result.provenance.path, result.manifest);
  if (result.session) {
    await save("smoke-mint.json", result.mint);
    await save("session.json", result.session);
  }
  console.log("[OK] Private wallet evidence verified. Manifest SHA-256 " + result.provenance.checksum);
}
if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch(() => {
    console.error("[FAIL] Check private inputs, clean source, network, receipts, state and new output directory. Do not resend.");
    process.exitCode = 1;
  });
}
