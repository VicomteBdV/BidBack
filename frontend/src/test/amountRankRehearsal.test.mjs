// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/rehearse-amount-rank.mjs", import.meta.url));
const names = ["canonical", "loser-rebid", "tied-remainder"];

it("checks independent wei ledgers and distinguishes both profiles offline", () => {
  const result = JSON.parse(execFileSync(process.execPath, [script, "--check-ledgers"], { encoding: "utf8" }));
  expect(result.scope).toBe("offline-ledgers-only");
  expect(result.scenarios.map(s => s.name)).toEqual(names);
  expect(result.current.rewardBidderB).toBe("9500000000000000");
  expect(result.legacy.rewardBidderB).toBe("3800000000000000");
}, 15000);

it("rejects an external RPC argument before loading artifacts or starting Anvil", () => {
  const result = spawnSync(process.execPath, [script, "--rpc-url", "https://example.invalid"], { encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Unsupported rehearsal arguments");
});

it("checks the supplementary NFT mint evidence with mocked receipts", () => {
  const suite = fileURLToPath(new URL("../../scripts/verify-smoke-mint.test.mjs", import.meta.url));
  execFileSync(process.execPath, ["--test", suite], { windowsHide: true, timeout: 25000 });
}, 30000);

// The setup builder exercises POSIX symlinks. The lifecycle wrapper uses Bash.
it.runIf(process.platform === "linux")("checks setup isolation, the wrapper and schema 2 collection on Linux", () => {
  const suites = ["build-testnet-setup", "local-lifecycle-core", "verify-base-sepolia-lifecycle", "collect-base-sepolia-evidence"]
    .map(name => fileURLToPath(new URL(`../../scripts/${name}.test.mjs`, import.meta.url)));
  execFileSync(process.execPath, ["--test", ...suites], { windowsHide: true, timeout: 30000 });
}, 35000);

// Frontend-only checkouts may lack Foundry. The repository's GitHub job installs it
// and builds the contracts before Vitest, so missing prerequisites there must fail.
const available = existsSync(new URL("../../../out/AuctionHouse.sol/AuctionHouse.json", import.meta.url)) &&
  spawnSync("anvil", ["--version"], { windowsHide: true }).status === 0;
it.skipIf(!available && process.env.GITHUB_ACTIONS !== "true")("replays the five-role cycle and two allocation cases in disposable Anvil", () => {
  const result = JSON.parse(execFileSync(process.execPath, [script], { encoding: "utf8", timeout: 90000, windowsHide: true }));
  expect(result.scope).toBe("disposable-anvil-only");
  expect(result.chainId).toBe(31337);
  expect(result.formula.formulaId).toBe("amount-rank-v1");
  expect(result.results.map(r => [r.name, r.residual, r.duplicateRejections])).toEqual(names.map(name => [name, "0", 5]));
  expect(new Set(result.transactions.map(tx => tx.hash)).size).toBe(59);
  expect(Object.keys(result.gasByRole).length).toBe(5);
  console.info("Anvil 31337 | 28 canonical transactions | 59 total | 15 duplicate rejections | gas by role", result.gasByRole);
}, 120000);
