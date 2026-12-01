import type { Address, PublicClient } from "viem";
import { checkAbort } from "./internal/abort.js";
import { readDeliveryWindow } from "./internal/escrow.js";
import { deliverySteps } from "./internal/poll.js";
import type { TransferRow } from "./types.js";

/** Watch an existing deployment using only chain reads. The saved deployment
 * block lets an observer reopening after the deadline recover on-time deliveries. */
export async function* observeTransferDelivery(params: {
  publicClient: PublicClient;
  escrowAddress: Address;
  selectorMapping?: Record<string, string>;
  transfers: TransferRow[];
  fromBlock: bigint;
  maxBlockRange?: bigint;
  abortSignal?: AbortSignal;
}) {
  checkAbort(params.abortSignal, { escrowAddress: params.escrowAddress });
  const window = await readDeliveryWindow(params.escrowAddress, params.publicClient, params.selectorMapping);
  yield* deliverySteps({
    publicClient: params.publicClient, transfers: params.transfers, fromBlock: params.fromBlock,
    window, maxBlockRange: params.maxBlockRange, signal: params.abortSignal,
  });
}
