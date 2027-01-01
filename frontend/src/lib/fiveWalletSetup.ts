import type { Address, Hex } from "viem";
import type { DeploymentRoles } from "./testnetDeploymentPlan";
import { confirmTestnetDeployment, type DeploymentReadClient, type DeploymentConfirmationResult } from "./testnetDeploymentConfirmation";

export type FiveWalletConfig = Readonly<{
  version: 2; chainId: 84532; sourceCommit: string;
  roles: DeploymentRoles & Readonly<{ seller: Address; bidderA: Address; bidderB: Address }>;
}>;
export type WalletCheckpoint = Readonly<{ number: Hex; hash: Hex }>;

export async function confirmFiveWalletSetup(client: DeploymentReadClient, config: FiveWalletConfig, startingNonce: number,
  hashes: readonly Hex[], anchor?: WalletCheckpoint): Promise<DeploymentConfirmationResult> {
  const { deployer, finalOwner, feeRecipient } = config.roles;
  if (config.sourceCommit !== process.env.BIDBACK_SETUP_SOURCE || (!anchor && hashes.length))
    return { status: "blocked", reason: "input" };
  return confirmTestnetDeployment(client, { chainId: config.chainId, roles: { deployer, finalOwner, feeRecipient }, startingNonce },
    { chainId: config.chainId, account: deployer, nonce: startingNonce + hashes.length }, hashes,
    { config: { ...config, roles: { ...config.roles } }, anchor: anchor && { ...anchor } });
}
