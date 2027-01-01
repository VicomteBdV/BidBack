import type { Address, Hex } from "viem";
import type { UnsignedDeploymentIntent } from "./testnetDeploymentPlan";
import type { FiveWalletConfig } from "./fiveWalletSetup";

export type WalletStep = Readonly<{ intent: UnsignedDeploymentIntent; contractAddress: Address | null }>;
export const smokeRuntime: Hex;
export function walletSequence(config: FiveWalletConfig, startingNonce: number, artifacts: unknown, smoke: unknown): readonly WalletStep[];
export function checkWalletRecord(step: WalletStep, hash: Hex, tx: unknown, receipt: unknown): void;
