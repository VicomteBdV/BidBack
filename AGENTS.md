# BidBack agent instructions

Read only the [workflow sections](docs/CODEX_WORKFLOW.md), [skills](.agents/skills/) and source excerpts needed for the task. Keep decisions, code and dated evidence distinct. Report substantive conflicts to the user before affected work. Never silently change product behavior or advance readiness.

Prefer one coherent workstream per Codex conversation. Consider a fresh conversation at completion, a major scope change, high context use or when resuming a long thread after an extended break. If usage is visible, plan ahead around 75%, without interrupting work mid-step. When switching, secure a safe checkpoint, update existing project files with only the missing state (including unmerged work, checks, blockers and next action) and offer a short restart prompt. Preserve all approval and verification gates.

Consult [product status](docs/PRODUCT_STATUS.md) for evidence, [roadmap](docs/ROADMAP.md) for gates, [architecture](docs/ARCHITECTURE_DECISIONS.md) for choices and the economic [spec](docs/ECONOMIC_MODEL_V1_SPEC.md) and [decision](docs/ECONOMIC_MODEL_V1_DECISION.md) for economics.

## Product and invariants

BidBack is an NFT auction marketplace with conditional redistribution. Exclude gambling, lending, leverage, derivatives, financial products and guaranteed yield. No product minting. Only local mock NFTs and test-only minting are allowed. All frontend copy is English.

- Final price = highest valid bid. Gross premium = final price − starting price. Net premium = gross premium − protocol fee − configured costs. Only actual net premium funds redistribution. No premium means no fee or redistribution.
- Refund losing caps in full and winner surplus above final price. Never spend refundable caps on rewards. Cap refunds exclude network fees.
- Keep AuctionHouse, EscrowVault, NFTVault, DistributionVault, ReputationAdapter and ParamsController modular. Separate custody, accounting, scoring and parameters. Preserve custody, accounting, solvency and permissions. Bound participants and loops. Guard settlement and claims against reentrancy.
- Use pull ETH claims and pull NFT release after finalization. Pause must leave refunds, proceeds, fees, redistribution and finalized NFT release available. Production ownership requires approved multisig/timelock governance, never an EOA.

## Scope and ownership

GitHub VicomteBdV/BidBack is authoritative. Follow [engineering continuity](docs/ENGINEERING_CONTINUITY.md) before changes and at handoff. Fetch and compare, preserve divergent work, keep restricted research and evidence in the verified private archive. Publish reviewed increments promptly. Never leave essential work solely on one device. Confirm checkout, branch, revision and actual tools within scope. The canonical Codespaces path is `/workspaces/BidBack`.

Primary Codex is Technical Lead and owns routine decisions. A direct user request can authorize work. Before edits describe diagnosis, exact paths, risk, acceptance, checks, owners and permitted operations. Respect narrower instructions and user-supplied READY_FOR_CODEX packages. Examples and inspection paths grant no rights. Work within approval without asking twice. A migration never authorizes itself. Existing restrictions bind until integration.

- Escalate product, strategy or architecture decisions, added cost, significant data/production risk, destructive or hard-to-reverse actions, substantive changes to prior decisions or instructions, and unresolved choices. Stop before affected work or scope expansion until approved.
- Identify the reason and stopping point for explicit intermediate approval of substantive changes to contracts, economics, custody, accounting, security, governance, dependencies, CI, sensitive manifests/configuration, deployments or public transactions. Judge actual effect. Prior explicit approval of that decision suffices.
- Delegate independent work and reviews only to relevant [roles](.codex/agents/) with minimal context, exact paths, checks and concise returns. One writer per file. Use isolated worktrees only when warranted and authorized. Mechanism handles authorized analysis, specs and simulations. Only Protocol translates approved economics to Solidity on explicit assignment. Verify effective permissions. Agents and skills confer no Git, connector-write, signing, funding or deployment authority.
- Never receive or retrieve private keys, seeds or production secrets. Users control public wallet actions. Public-chain key use and transactions require explicit user requests.

## Checks and delivery

- Reuse helpers. Set frontend UX, visual and recovery criteria up front. A build alone cannot verify them. During iteration target the affected behavior. Before commit inspect the complete diff including new files and require all [release checks](.agents/skills/release-verification/SKILL.md) green. Reuse reliable CI only for covered checks at the relevant revision/configuration.
- Require independent read-only QA and, for sensitive work, Security review. QA checks scope, acceptance and evidence for the exact diff/base and returns PASS or FAIL. Missing required proof blocks PASS and delivery. Reviewers make no fixes and never review their own work. Lead routes one correction list to owners on the same branch/PR.
- Lead owns integration and Git. Modify only approved files. No implicit changes to contracts, CI, dependencies or manifests. The standing mandate covers named scoped branches, exact staging, coherent commits, non-forced branch pushes, draft PRs with scope, diff and evidence, and gated routine PR merges into main only. Name each authorized operation, branch and exact paths. No direct writes to main, red CI bypass, force-push, branch deletion, deployment or public transaction under this mandate.
- Never use git add -f. Stage exact paths only. Never stage unrelated work, secrets, broadcast/, cache/, out/, .next/, node_modules/ or generated chain 31337 deployment data. Follow [staging and Git rules](docs/CODEX_WORKFLOW.md#diff-review-and-precise-staging).
- Record and recheck PR, HEAD, base, current protections, green required CI, independent PASS and cleared blockers before merge. Review each new commit's delta and refresh CI. Recheck compatibility on base changes. PASS alone grants no permission. Exceptions require explicit user authorization for that PR and HEAD.

Give a [short report](docs/CODEX_WORKFLOW.md#expected-completion-report) with files, decisions, evidence, limits, missing commands, actions taken and PR/commit links when available.
