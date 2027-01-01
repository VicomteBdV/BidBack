# Controlled Base Sepolia Deployment Runbook

This runbook prepares a fresh controlled Base Sepolia deployment. It does not authorize or perform a deployment. Broadcast, public RPC access and transactions always require separate explicit approval.

**Current status — 22 August 2026: One complete canonical Base Sepolia cycle validated.** The accepted auction `#2` run used the six-contract deployment recorded in `frontend/public/deployments/84532.json` and is documented in [`evidence/base-sepolia/2026-08-22-auction-2-bd56f90/REPORT.md`](./evidence/base-sepolia/2026-08-22-auction-2-bd56f90/REPORT.md). This runbook remains applicable to an explicitly approved replacement deployment; it does not imply that another deployment is currently required.

## Safety Boundary

- Base Sepolia chain ID: `84532`.
- Test ETH and explicitly valueless test NFTs only.
- No private key, seed phrase, `.env` file or credential-bearing RPC URL in the repository.
- No guaranteed reward language.
- No hosted frontend, relayer, account abstraction, WalletConnect or indexer in this lot.
- `ENABLE_LOCAL_DEV_ACTIONS` must be false or unset outside Anvil.

## Fresh Deployment Decision

Use a fresh deployment when an explicitly approved replacement is required. A fresh isolated deployment starts with zero credits and an unambiguous accounting baseline. Do not overwrite or silently substitute the current accepted manifest.

The current Base Sepolia deployment source of truth is `frontend/public/deployments/84532.json` at commit `bd56f9005b52dcae61b8c16599f10e67e29de3f6`. Its canonical lifecycle is confirmed, while deployment transaction hashes, checksums, exact block metadata, and BaseScan source-verification status remain pending archival evidence. A future run may reuse it only after current state and provenance are reviewed for that run.

The existing `script/DeployTestnet.s.sol` is the approved core deployment script and must not be modified for this run. It deploys the six core modules, wires the vaults once and transfers ownership to `TESTNET_OWNER`. It does not deploy a test NFT or create an auction.

## Roles

Prepare five distinct public addresses:

- `W_OWNER`: deployer and `TESTNET_OWNER`;
- `W_SELLER`: `TESTNET_SMOKE_NFT_RECIPIENT` and auction seller;
- `W_FEE`: `TESTNET_FEE_RECIPIENT`;
- `W_A`: bidder A;
- `W_B`: bidder B.

The owner EOA is temporary testnet administration, not production governance.

## Five-wallet extension procedure

**Preparation only.** Keep four separate approvals for funding, six creations, nine administrative calls and the signed cycle (two NFT operations plus T1-T11). A merge, checkbox, valid receipt or private manifest grants none of these. Keep the public deployment and existing claims available. Changing the marketplace target or publishing any evidence requires a separate decision. The Foundry signing and sync instructions below apply only to the Foundry path. Never convert an extension journal into a Foundry broadcast.

### Before connecting

1. Use a clean, approved checkout with LF Solidity sources, Node 22 and locked dependencies. Compare the six artifacts and the separate LocalERC721 build with `node frontend/scripts/rehearse-amount-rank.mjs --check-artifacts` after compilation. Require the complete [Anvil rehearsal](BASE_SEPOLIA_SMOKE_TEST.md#five-role-rehearsal-and-signing-boundary) and independent reviews.
2. Build the isolated static setup with `RENDER_GIT_COMMIT="$(git rev-parse HEAD)" node frontend/scripts/build-testnet-setup.mjs` from the root. Review the build inputs, compare `setup-build.json` with that checkout and serve only the approved static export on the controlled origin. A matching build stamp is an operator assertion. It cannot authenticate an untrusted site. Never use a copied fragment without comparing every role and the full SHA out of band.
3. Keep the following JSON in an external private folder. Replace the placeholders with EIP-55 addresses and the full lowercase SHA. Only the two owner fields coincide. Use five test-only accounts with no code, no real assets and no competing pending transaction. Separately verify role control and wallet behavior, including changing accounts. Append `#setup=` plus the URI-encoded JSON to the reviewed setup address locally. Do not share links or evidence.

```json
{
  "version": 2,
  "chainId": 84532,
  "sourceCommit": "<reviewed SHA>",
  "roles": {
    "deployer": "<W_OWNER>",
    "finalOwner": "<W_OWNER>",
    "feeRecipient": "<W_FEE>",
    "seller": "<W_SELLER>",
    "bidderA": "<W_A>",
    "bidderB": "<W_B>"
  }
}
```

A version 1 link or journal retains its original single-account, 15-operation semantics, including supported historical relay recovery. Never change its version or reuse a deployer with an unresolved checkpoint. Version 2 uses the same account lock and storage namespace to detect conflicts. Use one browser profile, origin and tab for all setup steps. Browser locks cannot exclude other devices.

### Stop after six and again after fifteen

Use only the selected extension and explicit personal confirmations on 84532. Verify identity, network, recipient, calldata, gas and balance before each request. Require value plus twice total network fees including L1 data. The UI caps execution fees only. Stop for any warning, account switch, increased fee, nonzero setup value, batch, delegation, relay or unsupported transaction. Use direct type 2 transactions for all 17 owner steps. Wait for verification after each. Two observed confirmations do not establish L1 finality.

- **Deployment authorization** covers ParamsController, NFTVault, EscrowVault, DistributionVault, ReputationAdapter and AuctionHouse in that order. Verify the last constructor pays W_FEE.
- **Administrative authorization** covers setting AuctionHouse on NFTVault, EscrowVault and DistributionVault once each, then six ownership confirmations in creation order to W_OWNER. Export the 15-step journal and pause.
- Independently verify the 15 transactions using a trusted read-only RPC with historical state, raw receipts and canonical block support. Use an independently retained configuration and a new private output directory. Commands below run from the approved clean checkout. The RPC URL is runtime-only.

```bash
node frontend/scripts/wallet-manifest.mjs --rpc-url "$BIDBACK_RPC_URL" \
  --config "$PRIVATE/config.json" --journal "$PRIVATE/bidback-five-wallet-15.json" \
  --output "$PRIVATE/core"
```

Review `deployment-proof.json`, `preflight.json` and the six-address `wallet-<sha256>.json`. Its deterministic timestamp is the final ownership block UTC. The `wallet-extension-v2:` source binds the SHA-256 of the reconstructed core proof, including source, artifacts, configuration, nonce, block identities and ordered receipts. The filename binds the exact manifest bytes. Verify all six sources and constructors independently. Confirm the preflight is current, the 20 parameters, formula, permissions, fresh auction ID 1 and zero escrow agree. This is the before-P1 check for this path. Repeat in a new directory if stale. The UI asks for personal attestation of independent review. It cannot grant approval or prove who controlled an address.

### Separate test NFT and session

Only after signed-cycle approval, deploy the pinned valueless LocalERC721 contract (P1) with the fixed name and symbol, then separately mint token 1 to W_SELLER. No product mint or marketplace route is provided here. Anyone can mint before confirmation. A pending simulation cannot reserve the next ID. Stop if the next ID, event, owner, approvals or code differs. Never retry with token 2. Export the final 17-step journal and compare it with the original manifest. Supply its exact path as `$CORE_MANIFEST`.

```bash
node frontend/scripts/wallet-manifest.mjs --rpc-url "$BIDBACK_RPC_URL" \
  --config "$PRIVATE/config.json" --journal "$PRIVATE/bidback-five-wallet-17.json" \
  --manifest "$CORE_MANIFEST" --run-id "$RUN_ID" --output "$PRIVATE/verified"
```

Keep `session.json`, `wallet-setup.json` and its checksummed manifest together. Keep the independent `smoke-mint.json` outside the snapshot directory. Verify the single Transfer from zero to the seller before T1. The schema 2 verifier and collector rebuild the evidence from the chain on import, including historical state at ownership and mint even after settlement. Use [the session commands](BASE_SEPOLIA_SMOKE_TEST.md) only after independently aligning and approving an isolated marketplace target. P1 remains CREATE. Its separate mint is outside the twelve action hashes and eleven snapshots.

If interrupted, preserve local storage and export the checkpoint. Resolve the original wallet, account, nonce and hash. Re-verify without resending. Import never overwrites a different journal. A pending or unknown result, lost state, inconsistent source, unsupported RPC, changed block, reverted operation or unexpected token requires investigation before proceeding. A recorded refusal may be reviewed again after fresh checks. An inconsistent mined transaction or a consumed nonce may require abandoning this candidate and getting a new decision. Restoring a manifest cannot reverse chain state.

## Pre-Broadcast Validation

Run the full Windows or Codespaces validation suite documented in `BASE_SEPOLIA_SMOKE_TEST.md`. Review the exact commit and require a clean approved diff.

Set deployment values only in the secure execution environment:

```text
TESTNET_RPC_URL=<Base Sepolia RPC>
TESTNET_PRIVATE_KEY=<W_OWNER signing key>
TESTNET_OWNER=<W_OWNER public address>
TESTNET_FEE_RECIPIENT=<W_FEE public address>
TESTNET_SMOKE_NFT_RECIPIENT=<W_SELLER public address>
```

Never echo or record the signing key. Public addresses can be recorded.

## Core Dry-Run

After separate approval, run without `--broadcast`:

```text
forge script script/DeployTestnet.s.sol:DeployTestnet --rpc-url "$TESTNET_RPC_URL" -vvv
```

Confirm six creates, correct constructor inputs, three one-time vault links, ownership ending at `W_OWNER`, fee recipient `W_FEE`, no mock NFT and no demo auction.

## Controlled Core Broadcast

Only after human review and a separate broadcast authorization:

```text
forge script script/DeployTestnet.s.sol:DeployTestnet --rpc-url "$TESTNET_RPC_URL" --broadcast -vvv
```

Retain every deployment, wiring and ownership transaction hash from the Foundry artifact. Do not commit `broadcast/`, `cache/` or `out/`.

## Public Manifest

Generate the manifest from the successful broadcast:

```text
npm run testnet:sync -- 84532
npm run validate:deployment -- 84532
```

`frontend/public/deployments/84532.json` is explicitly allowed by `.gitignore`; local `31337.json` and other generated deployment files remain ignored. Do not use `git add -f`.

The public manifest must omit `localNft`. Record its checksum and confirm its addresses match the verified broadcast.

## Deployment Verification

Run the existing deployment verifier with explicit expected public addresses:

```text
EXPECTED_OWNER=<W_OWNER> \
EXPECTED_FEE_RECIPIENT=<W_FEE> \
BIDBACK_RPC_URL=<Base Sepolia RPC> \
npm run verify:deployment:onchain -- 84532
```

Additionally verify source and constructor arguments on BaseScan. The repository verifier checks bytecode presence, not source-bytecode equivalence.

Expected exact parameters:

```text
fee bps                    500
redistribution bps         5000
minimum participants       2
SCR weights                6000 / 3000 / 1000
minimum bid increment      500 bps
per-user reward cap        4000 bps
maximum participants       64
minimum duration           3600 seconds
anti-snipe                 600 / 600 seconds, max 6
minimum exposure           300 seconds
minimum net premium        0.01 ETH
EF / ET / II caps          1e18
paused                     false
```

## Separate Smoke NFT

`script/DeployBaseSepoliaSmokeNft.s.sol` reuses the existing simple `LocalERC721` implementation solely as a valueless public-testnet helper. It is technically sufficient for mint, ownership, approval and safe transfer, so no second ERC-721 implementation is needed.

Dry-run first and confirm recipient `W_SELLER`. After separate authorization, deploy it independently. Its token ID `1` is minted to `W_SELLER`.

Dry-run command:

```text
forge script script/DeployBaseSepoliaSmokeNft.s.sol:DeployBaseSepoliaSmokeNft --rpc-url "$TESTNET_RPC_URL" -vvv
```

Separately approved broadcast command:

```text
forge script script/DeployBaseSepoliaSmokeNft.s.sol:DeployBaseSepoliaSmokeNft --rpc-url "$TESTNET_RPC_URL" --broadcast -vvv
```

Record the NFT deployment hash, address, token ID and recipient. Do not run the smoke NFT script more than once for the canonical run.

The helper:

- is not part of BidBack core;
- is not included in `84532.json`;
- must not be described as a marketplace-minted or valuable NFT;
- can be replaced for later runs without redeploying BidBack core.

## Frontend Configuration

Configure the untracked local frontend environment with:

```text
NEXT_PUBLIC_CHAIN_ID=84532
NEXT_PUBLIC_CHAIN_NAME=Base Sepolia
NEXT_PUBLIC_WALLET_RPC_URL=<wallet-accessible RPC>
NEXT_PUBLIC_BLOCK_EXPLORER_URL=https://sepolia.basescan.org
BIDBACK_CHAIN_ID=84532
BIDBACK_RPC_URL=<server-side RPC>
ENABLE_LOCAL_DEV_ACTIONS=false
```

Never expose a credential-bearing server RPC through `NEXT_PUBLIC_*`.

Before the smoke, confirm local-dev controls are absent, wallet-signed controls remain available, wrong-network switching targets 84532, read-only pages work without a wallet, and no `/api/dev/*` request is used.

## Funding Plan

Use the estimates in `BASE_SEPOLIA_SMOKE_TEST.md`: owner approximately `0.05 ETH`, seller `0.005`, bidder A `0.035`, bidder B `0.020`, fee recipient `0.002`, always adjusted to transaction value plus twice the current gas estimate.

## Execution Handoff

After a future deployment, manifest, source and frontend checks pass, follow `BASE_SEPOLIA_SMOKE_TEST.md` exactly for P1 and T1–T11. Derive the auction ID from `nextAuctionId`; do not hard-code it. Auction `#2` is the identifier of the accepted 22 August 2026 run only.

## Failure and Recovery

Before any deposit, stop on an address, chain, bytecode, source, owner, parameter, wiring, pause, NFT or frontend mismatch. Do not replace the manifest with an unverified deployment.

If an auction already exists, preserve it. With no bids, wait, finalize and let the seller reclaim. With bids, wait, finalize and complete legitimate exit claims. A recovered run does not count as a successful canonical smoke.

## Evidence and Status

For each future run, retain deployment hashes, addresses, source-verification links, manifest checksum and lifecycle evidence. Create or accept that run's evidence report and update product status only after its public cycle succeeds and is reviewed. The accepted 22 August 2026 run remains bounded by the confirmed and pending fields in its own report.
