import { TransferAbortedError } from "../errors.js";
import type { Address, Hash } from "viem";

export function checkAbort(
  signal: AbortSignal | undefined,
  context?: {
    escrowAddress?: Address;
    withdrawHash?: Hash;
    withdrawError?: unknown;
  },
): void {
  if (signal?.aborted) {
    throw new TransferAbortedError(context);
  }
}

/** Apply only to fetches using this signal and reads from their response bodies. */
export function fundedRequestErrorHandler(params: { abortSignal?: AbortSignal; escrowAddress: Address }) {
  return (cause: unknown): never => {
    const signal = params.abortSignal;
    if (signal?.aborted && (cause === signal.reason || (cause instanceof Error && cause.name === "AbortError"))) {
      throw new TransferAbortedError({ escrowAddress: params.escrowAddress, cause });
    }
    throw cause;
  };
}
