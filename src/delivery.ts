import type { Address, Hash, PublicClient } from "viem";
import { checkAbort } from "./internal/abort.js";
import { readDeliveryWindow } from "./internal/escrow.js";
import { deliverySteps } from "./internal/poll.js";
import type { TransferRow } from "./types.js";

/** Watch a historical fixed-window deployment using only chain reads.
 * Current reservation-lease contracts have no escrow-wide payment deadline. */
export async function* observeTransferDelivery(params: {
  publicClient: PublicClient;
  escrowAddress: Address;
  selectorMapping?: Record<string, string>;
  transfers: TransferRow[];
  /** Original mined deployment hash, used to exclude its entire block. */
  deployHash: Hash;
  /** Optional inclusive cursor when intentionally observing only later history. */
  fromBlock?: bigint;
  maxBlockRange?: bigint;
  abortSignal?: AbortSignal;
}) {
  checkAbort(params.abortSignal, { escrowAddress: params.escrowAddress });
  const readWindow = (head?: { number: bigint; timestamp: bigint }) =>
    readDeliveryWindow(params.escrowAddress, params.publicClient, params.deployHash, params.selectorMapping, head);
  const window = await readWindow();
  yield* deliverySteps({
    publicClient: params.publicClient, transfers: params.transfers, fromBlock: params.fromBlock,
    window, finalizedWindow: readWindow, maxBlockRange: params.maxBlockRange, signal: params.abortSignal,
  });
}
