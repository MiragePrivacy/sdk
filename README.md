# @mirageprivacy/sdk

Use the Mirage TypeScript SDK when a recipient needs USDC or USDT at an ordinary Ethereum address and you want to avoid publishing a direct payment from the sender’s wallet. The sender funds an escrow. A Nomad node pays the recipient from its own liquidity. The amounts and timing of both onchain transactions are public and can provide clues about their relationship.

For a signed quote, the Mirage API receives the sender, assets, amounts and salted commitments to the participants. After funding, the API learns one address per screening request and can group those addresses by quote and deployment. The recipient-to-row mapping goes to the attested Nomad enclave in the encrypted signal. With a single recipient, the relationship can be inferred from the participant set. See the [SDK overview](https://docs.mirageprivacy.com/developers/sdk/overview/) and [supported tokens and networks](https://docs.mirageprivacy.com/learn/help/tokens-and-networks/).

The API signs an admission receipt when it accepts the encrypted request for delivery. The version 2 receipt binds the chain, escrow, quote commitment, ciphertext hash and acceptance time. The SDK verifies the signature against the attested compliance keys. On resume, `prepared.complete()` looks up the original receipt before requesting approval again. Recipient delivery is observed separately onchain.

## Install

Install this revision and its `viem` peer dependency for the API and Nomad releases that use version 2 pricing authorizations. This is the revision used by the Ethereum app. [Participant commitment change](https://github.com/MiragePrivacy/sdk/pull/47)

```sh
npm install 'git+https://github.com/MiragePrivacy/sdk.git#e9916f6e7ecdc9c701064646142429f498f4f7dd' viem
```

Match the SDK to both the pricing authorization used before execution and the admission receipt returned after the encrypted request is accepted. Version 1 admission receipts signed the funding-based deadlines `executeUntil` and `redeemUntil`. Version 2 receipts omit those fields. Each receipt verifier accepts its own version.

| Client | Recipient disclosure to the API | Admission receipt |
| --- | --- | --- |
| Published npm `@mirageprivacy/sdk@0.6.1` | Recipient addresses in signed quote rows, separate screening requests during preparation | Version 1 |
| Source revision `a70f3f0` | Recipient addresses in signed quote rows and the post-funding approval request | Version 1 |
| Source revisions `13c8631` and `43b9780` | Recipient addresses in signed quote rows and the post-funding approval request | Version 2 |
| Source revision `2b42cc7` | Recipient addresses in signed quote rows, individual post-funding screening requests and the final approval request | Version 2 |
| Source revision `e9916f6` (command above) | Individual post-funding screening requests open commitments from the quote. Final approval carries the deployment and quote reference | Version 2 |

A funded escrow keeps the refund rules of its deployed contract. For a historical escrow with a funding-based 30-minute window, pass `refundPolicy: "fixed-window"` to `getEscrowStatus`. For a per-reservation lease escrow, the default checks whether a node has a live reservation. See [Cancellation](#cancellation).

## Prepare a USDC payment on Ethereum

Use `previewTransfer` to estimate fees while the sender edits the payment. When the sender is ready to request a signed quote, call the function below with the wallet’s EIP-1193 provider, the recipient address, and a decimal USDC amount such as `"12.50"`. Ethereum USDC amounts must be exact multiples of `0.000001` USDC. The SDK rejects a zero or invalid recipient address, the funding wallet as a recipient, and identical asset, recipient and amount rows within a batch.

```ts
import { networks, prepareTransfer } from "@mirageprivacy/sdk";
import {
  createPublicClient, createWalletClient, custom, formatUnits, http, isAddressEqual, parseUnits,
  type Address, type EIP1193Provider,
} from "viem";
import { mainnet } from "viem/chains";

const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const USDC_DECIMALS = 6;
const publicClient = createPublicClient({ chain: mainnet, transport: http() });

export async function quoteUsdcPayment(
  provider: EIP1193Provider,
  recipient: Address,
  amountInUsdc: string,
) {
  const fraction = amountInUsdc.split(".")[1] ?? "";
  if (/[1-9]/.test(fraction.slice(USDC_DECIMALS))) {
    throw new Error("Enter an amount in whole multiples of 0.000001 USDC.");
  }
  const amount = parseUnits(amountInUsdc, USDC_DECIMALS);
  if (amount <= 0n) throw new Error("Enter a positive USDC amount.");

  const [account] = await provider.request({ method: "eth_requestAccounts" });
  if (!account) throw new Error("Connect a wallet to prepare a payment.");

  if (isAddressEqual(account, recipient)) {
    throw new Error("Choose a recipient other than the funding wallet.");
  }

  const walletClient = createWalletClient({ account, chain: mainnet, transport: custom(provider) });
  if (await walletClient.getChainId() !== mainnet.id) {
    throw new Error("Switch the wallet to Ethereum mainnet.");
  }

  const prepared = await prepareTransfer({
    tokenAddress: USDC,
    recipientAddress: recipient,
    amount,
    walletClient,
    publicClient,
    network: networks.ethereum,
  });

  return { prepared, serviceFeeInUsdc: formatUnits(prepared.fees.serviceFee.amount, USDC_DECIMALS) };
}
```

Show the recipient, amount, and quoted fee. After the sender confirms, iterate over `prepared.execute()` to request the wallet transactions and track delivery. Save `event.secrets` in private, durable storage when the SDK yields the `deploy` event so you can resume after a reload. The [transfer guide](https://docs.mirageprivacy.com/developers/sdk/transfers/) shows the event loop and recovery data.

## Staged execution

Consumers that expose separate approval and deployment controls can use the
same prepared transfer without reimplementing protocol logic:

```ts
const prepared = await prepareTransfer({
  transfers,
  senderAddress: walletClient.account.address,
  publicClient,
  network: networks.ethereum,
});

// Approve button. The generator yields immediately after each token approval.
const approvals = prepared.approve(walletClient);
let checkpoint;
while (true) {
  const next = await approvals.next();
  if (next.done) {
    checkpoint = next.value;
    break;
  }
  if (next.value.step === "approve") console.log(next.value.hash);
}

// Deploy button. Persist `deployed.secrets` immediately.
const deployed = await prepared.deploy(walletClient, checkpoint);

// Automatically submit and monitor after deployment.
for await (const event of prepared.complete(walletClient, deployed.secrets)) {
  console.log(event.step);
}
```

`ApprovalCheckpoint` and `TransferSecrets` are serializable stage boundaries.
The latter includes the blinding scalar, quote commitment, and opaque sealed
pricing authorization. Persist it immediately: a reload must submit the same
authorization that produced the deployed constructor.

To recover a deployment across a reload or a lost wallet response, pass a third
argument to `prepared.deploy` with `onPrepared(pending)` and `onBroadcast(hash)`.
The SDK awaits the first callback before asking the wallet to send. Save
`pending` in device-local storage with a serializer that preserves bigint
values, then attach the hash to the same record in the second callback.
Treat the checkpoint as private transfer material.

After reopening, call `recoverDeployment({ publicClient, pending, hash })` on
the original chain. The hash is optional. Without it, the SDK looks for the
original sender and nonce. On RPCs without historical state, supply the
creation hash from the wallet. Recovery verifies the mined creation against
the checkpoint and returns the deployment step for `prepared.complete`.
Recovery only reads from the chain.

## Networks

Built-in configs for `ethereum` and `sepolia`:

```ts
import { networks, createNetworkConfig } from "@mirageprivacy/sdk";

// Use a built-in config directly
const network = networks.ethereum;

// Or customize transport and attestation policy.
const custom = createNetworkConfig("ethereum", {
  rpcUrl: "https://my-rpc.example.com",
  attestation: { maxAgeSecs: 180 },
});
```

Attestation and Signal submission are routed through the API server's nomad
proxy at `{apiServer}/nomad/{chainId}`, so `NetworkConfig` has no `nomadUrl`
field and nodes are never contacted directly. Pointing at a local nomad node
now requires an API server with the proxy configured.

## Transfer lifecycle

`prepareTransfer` returns a `PreparedTransfer` with the API quote in `.fees` and an async `.execute()` pipeline:

1. **fees** - Public API service fee and exact funding requirements
2. **approve** - One exact approval per ERC-20 funding asset
3. **deploy** - Exact API-quoted escrow deployment
4. **screening** - `completed` counts unique participants that passed out of `total`. A `skipped` status means the API skips this chain and does not increment the count.
5. **compliance** - Execution approval bound to the deployment and quote
6. **signal** - Minimal encrypted Signal envelope submission to Nomad
7. **transfer** - A matching recipient payment observed onchain
8. **complete** - Matching payments observed for all requested rows

One ERC-20 row uses `EscrowERC20`, one native row uses `EscrowNativeZK`, and two or more rows use the ZK batch variant of `EscrowBatch`. The SDK commits to each delivery when preparing the transfer. Nomad later proves that each payment matches its commitment. The proof can settle the escrow without publishing which Ethereum transaction paid the recipient. The SDK emits `complete` as soon as it has observed every row. At that point a block reorganization can still affect a payment. Applications that require Ethereum finality should wait for the reported payments to be finalized. Escrow reimbursement may happen later.

### Cancellation

Pass an `AbortSignal` to stop local execution and monitoring.

```ts
const controller = new AbortController();

const prepared = await prepareTransfer({
  // ...params,
  abortSignal: controller.signal,
});

// Cancel from UI, network change, etc.
controller.abort();
```

Aborting stops local execution and monitoring. A submitted transaction continues onchain. On the revision pinned above, aborting an admission request can surface as a fetch error, and aborting delivery polling can yield a `TransferAbortedError` without an escrow address. After funding, use `escrowAddress` from the `TransferSecrets` saved at deployment to resume or check withdrawal eligibility. If the wallet response was interrupted before you saved the deploy event, use the [deployment recovery steps](#staged-execution).

Withdrawing the remaining funds requires an onchain transaction from the account that deployed the escrow. The SDK records this account in `deployed.secrets.senderAddress`. When someone reopens the transfer, compare the connected wallet address with the saved address using viem's `isAddressEqual` before offering withdrawal.

`getEscrowStatus({ escrowAddress, publicClient, selectorMapping })` checks the reservation at the latest chain block. For a lease-based escrow, it reports `cancellable: true` when no node holds a live reservation. Preserve the complete selector mapping returned for that deployment.

Escrows deployed while refunds also waited 30 minutes after funding (before per-reservation leases) need `refundPolicy: "fixed-window"`, which additionally checks the contract's collection deadline. That policy rejects failed deadline reads and reports an uninitialized deadline as ineligible.

`cancelTransfer({ escrowAddress, publicClient, walletClient, account, selectorMapping })` simulates the withdrawal from `account`, checking the caller's authority and the remaining funds. If the simulation succeeds, the SDK asks the wallet to submit the transaction with 20% gas headroom. A state change before inclusion can still cause a revert.

### Resuming a transfer

If a transfer fails after the escrow is deployed (e.g. account change, abort, timeout), you can resume from where it left off:

```ts
const prepared = await prepareTransfer({
  // ...same params,
  resume: savedTransferSecrets,
});

for await (const event of prepared.execute()) {
  // Checks admission before resuming screening or monitoring delivery.
}
```

## Sharing transfer history with a workspace

Workspace sharing is optional. Sending a payment with `prepareTransfer` does not upload its history. An app that enables sharing through `@mirageprivacy/sdk/workspaces` can upload an encrypted history record once the escrow deployment is mined. Workspace members with read access can see the recipients, assets, amounts, and transaction hashes, as well as the sender address when supplied. They can follow pending, failed, successful, and cancelled transfers. The history record omits the secrets needed to resume execution.

For integrations upgrading from npm `0.6.1` to the source revision above, use `TransferHistory` and `transferHistory` in place of `CompletedHistory` and `completedHistory`. The helpers for parsing and merging that state are now `parseTransferHistory` and `mergeTransferHistory`. After `HistorySync.pull` decrypts and verifies a record, read the current transfer from `SyncedHistory.body.state`. Its sibling `log` records the status, time, and author key for each signed change. Older completed records have an empty log.

When updating a cached signed record, use `mergeSignedHistory(cached, incoming)` to check that the new log extends the copy already seen. A reader syncing for the first time has no previous copy to compare. [History format and verification](https://github.com/MiragePrivacy/sdk/blob/a70f3f0df9655e753593ccf481b4991003d5d44c/src/workspaces/history.ts)

## Pricing

All amounts are `bigint` in raw token units. Use viem's `parseUnits`/`formatUnits` at the boundary.

For a batch payment, call `previewTransfer({ network, transfers })` before requesting a signed quote. Check `preview.capacity?.solvable`. A value of `true` means current node reports cover the batch, `false` means capacity is insufficient, and `null` means the reports are inconclusive. Single-payment previews omit `capacity`. The API checks capacity again when signing the quote. This field is available in the source revision above. [Batch capacity on transfer previews](https://github.com/MiragePrivacy/sdk/pull/45)

```ts
const prepared = await prepareTransfer({ /* ... */ });
const { fees } = prepared;

fees.serviceFee;      // one public { asset, amount } quote
fees.approvalGasEstimate; // optional sum of exact ERC-20 approval gas units
fees.deploymentGasEstimate; // optional API-simulated escrow deployment gas units
fees.totalWalletGasEstimate; // optional approvals + deployment gas units
fees.rewardAsset;     // escrow reward denomination
fees.rewardAmount;    // complete reward pot; internal split remains private
fees.depositByAsset;  // exact principal + reward funding by asset
fees.msgValue;        // exact native amount supplied during deployment
```

Multiply `totalWalletGasEstimate` by the current chain gas price to estimate the wallet's
native-token cost before private execution. It includes the exact quoted ERC-20 approvals and
escrow deployment; node execution is already funded by the service fee.

The SDK does not calculate or publish a platform/node split. Pricing formulas,
gas profiles, floors, ceilings, and execution limits are owned and signed by
the API.

## Token utilities

```ts
import {
  getTokenMetadata,
  getTokenBalance,
  getTokenAllowance,
  isNativeToken,
  NATIVE_TOKEN_ADDRESS,
} from "@mirageprivacy/sdk";

const meta = await getTokenMetadata(tokenAddress, publicClient);
// { address, name, symbol, decimals }

const balance = await getTokenBalance(tokenAddress, owner, publicClient);
const allowance = await getTokenAllowance(tokenAddress, owner, spender, publicClient);

// Native ETH is represented by the zero address
isNativeToken(NATIVE_TOKEN_ADDRESS); // true
```

## Service utilities

Use `fetchNetworkStatus(networks.ethereum)` to verify the encryption key with
the same attestation policy that the SDK uses for Ethereum transfers. It checks
the Mirage enclave signer and minimum security version and rejects debug enclaves.

```ts
import { fetchApiHealth, fetchNetworkStatus, fetchTransferLimit, networks } from "@mirageprivacy/sdk";

const network = networks.ethereum;
const key = await fetchNetworkStatus(network);
// key.verification includes the observed signer and enclave security version.

const health = await fetchApiHealth(network.apiServer);
const limit = await fetchTransferLimit(network.apiServer, network.chainId);
// limit is a USD amount string, null, or undefined.
```

For a stricter security-version floor, set `attestation.minimumIsvSvn` through
`createNetworkConfig("ethereum", overrides)` and pass that network to
`fetchNetworkStatus`. The other Ethereum attestation settings carry over.

## Error handling

SDK-defined errors extend `MirageError` and carry a machine-readable `code`. Calls to the wallet, RPC provider, and fetch can also throw their own errors.

```ts
import {
  MirageError,
  ApiError,
  ContractError,
  TransferAbortedError,
  TransferTimeoutError,
} from "@mirageprivacy/sdk";

try {
  for await (const event of prepared.execute()) { /* ... */ }
} catch (e) {
  if (e instanceof TransferAbortedError) {
    // Use the saved deployment if e.escrowAddress is absent.
  } else if (e instanceof TransferTimeoutError) {
    // Transfer event not observed within pollTimeout (default 2 min)
  } else if (e instanceof MirageError && e.code === "ACCOUNT_CHANGED") {
    // Wallet account switched mid-transfer
    // e.meta.expectedAccount, e.meta.actualAccount, e.meta.escrowAddress
  } else if (e instanceof ApiError) {
    // e.statusCode, e.body
  } else if (e instanceof ContractError) {
    // e.txHash
  }
  throw e;
}
```

## What this SDK does not do

- Wallet connection (use AppKit, MetaMask, etc.)
- ENS resolution
- Gas/price subscriptions (fetches on-demand; caller manages polling)
- Framework-specific state (React hooks, Svelte stores, etc.)
- Display formatting (use viem's `formatUnits`)

## License

UNLICENSED

### Screening and transfer admission

After funding, the SDK shuffles the sender and unique recipients. Each `POST /execution/screen` request sends one address and its salt with the deployment transaction hash and quote commitment. The API can associate these participants with the same payment. Signed quote rows contain assets and amounts, and transaction timing or a single recipient can help identify a row. Once screening passes, `POST /execution/approve` sends the deployment and quote references without participant addresses.

The API reuses stored screening decisions for that quote. Temporary failures can cause retries. A rejection after funding stops new checks and prevents execution approval. On resume the SDK first checks for an existing admission receipt. An admitted transfer bypasses screening and approval.

`fetchTransferPreflight(apiServer, { chainId, escrowType, signals })` accepts
signals of `{ asset, execution_mode, amounts }`, without participant addresses.
It reports amount policy and capacity as a snapshot.
Signed quotes repeat admission internally; a standalone preflight is not an
execution authorization or a liquidity reservation.

Use a matching API and Nomad release before preparing new transfers with this SDK. An older quote cannot open the participant commitments required by the new protocol. An already admitted transfer can resume from its receipt. For an older funded escrow that was never admitted, check its [cancellation rules](#cancellation) before starting a new transfer.


### Early-access whitelist removal

The early-access whitelist is removed. Clients must stop importing
`checkWhitelist`, `checkWhitelistToken`, or `WhitelistRequiredError`, passing
`TransferParams.accessToken`, or reading `ApiHealth.whitelistRequiredUsd` and
`TransferAdmission.requires_whitelist`. These are breaking public API removals.
Deploy the companion API whitelist removal before releasing this SDK to clients;
older servers can still reject requests through their legacy gate. Policy and
screening rejections continue to surface as `ApiError`. Amount limits, capacity
checks, address screening, attestation and execution approval remain enforced by
their existing paths.
