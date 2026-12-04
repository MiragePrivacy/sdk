import type { Address, PublicClient } from "viem";
import { parseAbiItem } from "viem";
import { DeliveryWindowClosedError, TransferTimeoutError } from "../errors.js";
import { checkAbort } from "./abort.js";
import { isNativeToken } from "../token.js";
import type { TransferEvent, TransferRow, TransferStep } from "../types.js";

const transferEventAbi = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

export interface DeliveredTransfer {
  transfer: TransferEvent;
  row: TransferRow;
  index: number;
}

/**
 * Providers cap how many blocks one eth_getLogs may span. 10k is the common
 * ceiling (Alchemy, Infura); a resumed transfer deployed further back than
 * that must be scanned in windows rather than one request.
 */
const DEFAULT_MAX_BLOCK_RANGE = 10_000n;

/**
 * Native deliveries cost one getBlock per block, so a far-behind resume is
 * caught up across ticks rather than in one blocking sweep.
 */
const NATIVE_BLOCKS_PER_TICK = 200n;

/**
 * A malformed request fails identically on every retry, so it must surface
 * instead of being absorbed until the poll deadline. Range and parameter
 * rejections are permanent in that sense; a dropped connection or a node
 * briefly behind the head is not.
 */
function isPermanentRpcError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  // A stale head resolves itself on the next tick, so it stays retryable even
  // though the provider reports it as an invalid range.
  if (message.includes("beyond current head")) return false;
  return (
    message.includes("exceed") ||
    message.includes("more than") ||
    message.includes("too large") ||
    message.includes("range is too") ||
    message.includes("query timeout")
  );
}

export interface DeliveryWindow {
  /** The timestamp is exclusive and the last block number is inclusive. */
  timestamp: bigint;
  lastBlock: bigint;
  firstBlock: bigint;
}

/** Find the last eligible block even when a user reopens the transfer after
 * expiry. Ethereum's strictly increasing block timestamps give a bounded search. */
type BlockClock = { number: bigint; timestamp: bigint };
const isClosed = (block: BlockClock, window: DeliveryWindow) =>
  block.number >= window.lastBlock || block.timestamp >= window.timestamp;

async function scanBoundary(client: PublicClient, head: BlockClock, start: bigint, window: DeliveryWindow) {
  const upper = head.number < window.lastBlock ? head.number : window.lastBlock;
  if (head.timestamp < window.timestamp) {
    return { through: upper, closed: head.number >= window.lastBlock };
  }
  if (upper < start) return { through: upper, closed: true };
  let lo = start;
  let hi = upper + 1n;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const block = mid === head.number ? head : await client.getBlock({ blockNumber: mid });
    if (block.timestamp < window.timestamp) lo = mid + 1n;
    else hi = mid;
  }
  return { through: lo - 1n, closed: true };
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Watch for each recipient's delivery, yielding as they land. The node sends a
 * separate transaction per recipient, so a batch completes incrementally
 * rather than all at once.
 *
 * Each on-chain delivery is matched to at most one row, so repeated rows with
 * identical parameters each consume a distinct delivery.
 */
export async function* pollTransfers(params: {
  transfers: TransferRow[];
  publicClient: PublicClient;
  fromBlock?: bigint;
  pollIntervalMs?: number;
  maxBlockRange?: bigint;
  signal?: AbortSignal;
} & ({ timeout: number; window?: never } | {
  window: DeliveryWindow;
  finalizedWindow?: (head: BlockClock) => Promise<DeliveryWindow>;
  timeout?: never;
})): AsyncGenerator<DeliveredTransfer, TransferEvent[]> {
  const {
    transfers,
    publicClient,
    timeout,
    signal,
    pollIntervalMs = 2000,
    maxBlockRange = DEFAULT_MAX_BLOCK_RANGE,
  } = params;

  let window = params.window;
  const first = (bound: bigint) => params.fromBlock !== undefined && params.fromBlock > bound ? params.fromBlock : bound;
  let startBlock = window ? first(window.firstBlock) : params.fromBlock ?? await publicClient.getBlockNumber();
  let scanningFinalized = false;
  let finalBoundary: Awaited<ReturnType<typeof scanBoundary>> | undefined;
  let lastObservedBlock: bigint | undefined;
  if (maxBlockRange <= 0n) throw new RangeError("maxBlockRange must be positive");
  const deadline = timeout === undefined ? undefined : Date.now() + timeout;

  const pending = new Set(transfers.map((_, i) => i));
  const claimed = new Set<string>();
  const observed = new Map<number, TransferEvent>();
  // Per-row scan cursors, so each poll resumes where the last one stopped
  // instead of re-walking the whole range. A transfer resumed long after its
  // deploy starts far behind the head and catches up across several ticks.
  const scanned = new Map<number, bigint>();
  const scannedLogs = new Map<number, bigint>();

  while (pending.size > 0 || (window && transfers.length > 0 && !scanningFinalized)) {
    checkAbort(signal);

    if (deadline !== undefined && timeout !== undefined && Date.now() >= deadline) {
      throw new TransferTimeoutError(timeout);
    }
    let boundary: Awaited<ReturnType<typeof scanBoundary>> | undefined;
    if (params.window && window) {
      try {
        if (finalBoundary) {
          boundary = finalBoundary;
        } else {
          const head = await publicClient.getBlock({ blockTag: scanningFinalized ? "finalized" : "latest" });
          boundary = await scanBoundary(publicClient, head, startBlock, window);
          if (!scanningFinalized && (pending.size === 0 || boundary.closed)) {
            const finalized = await publicClient.getBlock({ blockTag: "finalized" }).catch(() => undefined);
            const allObservedAtFinalHeight = pending.size === 0 && lastObservedBlock !== undefined &&
              finalized !== undefined && finalized.number >= lastObservedBlock;
            if (finalized && (allObservedAtFinalHeight || isClosed(finalized, window))) {
              // Even when every row was seen, their payments may have belonged to
              // different forks. Reassign them once against only finalized blocks
              // and the canonically funded escrow's payment window.
              window = await params.finalizedWindow?.(finalized) ?? window;
              startBlock = first(window.firstBlock);
              boundary = await scanBoundary(publicClient, finalized, startBlock, window);
              scanned.clear();
              scannedLogs.clear();
              claimed.clear();
              pending.clear();
              transfers.forEach((_, i) => pending.add(i));
              scanningFinalized = true;
            }
          }
          if (scanningFinalized && boundary.closed) finalBoundary = boundary;
        }
      } catch (error) {
        checkAbort(signal);
        if (isPermanentRpcError(error)) throw error;
        await sleep(pollIntervalMs);
        continue;
      }
    }

    const delivered: DeliveredTransfer[] = [];

    for (const index of pending) {
      const row = transfers[index];

      try {
        if (isNativeToken(row.tokenAddress)) {
          // Native ETH arrives as a plain transaction to the recipient, so the
          // blocks must be walked individually. Uncached: a stale head names a
          // block a lagging node cannot serve yet.
          const currentBlock = boundary?.through ?? await publicClient.getBlockNumber({
            cacheTime: 0,
          });

          // Blocks already walked are never re-fetched; anything past the head
          // this tick is picked up by the next one. Each block costs a request,
          // so a far-behind resume is capped per tick to stay responsive to
          // abort and to the deadline rather than blocking on a long catch-up.
          let blockNum = scanned.get(index) ?? startBlock;
          const until =
            currentBlock - blockNum > NATIVE_BLOCKS_PER_TICK
              ? blockNum + NATIVE_BLOCKS_PER_TICK
              : currentBlock;
          for (; blockNum <= until; blockNum++) {
            checkAbort(signal);
            const block = await publicClient.getBlock({
              blockNumber: blockNum,
              includeTransactions: true,
            });

            // Exact value, matching the ERC20 branch: a larger unrelated payment
            // to the same recipient is not this delivery.
            const candidates = block.transactions.filter(
              (tx) =>
                typeof tx !== "string" &&
                tx.to?.toLowerCase() === row.recipientAddress.toLowerCase() &&
                tx.value === row.amount &&
                !claimed.has(tx.hash),
            );

            let match: (typeof candidates)[number] | undefined;
            for (const candidate of candidates) {
              if (typeof candidate === "string") continue;
              // A reverted transaction still appears in the block but moved no
              // value, so it must not count as a delivery.
              const receipt = await publicClient.getTransactionReceipt({
                hash: candidate.hash,
              });
              if (window && (receipt.transactionHash !== candidate.hash || receipt.blockHash !== block.hash ||
                  receipt.blockNumber !== block.number || block.timestamp >= window.timestamp)) {
                throw new Error("The native delivery block changed during observation");
              }
              if (receipt.status === "success") {
                match = candidate;
                break;
              }
              claimed.add(candidate.hash);
            }

            if (match && typeof match !== "string") {
              claimed.add(match.hash);
              delivered.push({
                index,
                row,
                transfer: {
                  transactionHash: match.hash,
                  blockNumber: block.number,
                  amount: match.value,
                  from: match.from,
                  to: row.recipientAddress,
                },
              });
              break;
            }
          }
          scanned.set(index, blockNum);
        } else {
          const fetchWindow = (fromBlock: bigint, toBlock?: bigint) =>
            publicClient.getLogs({
              address: row.tokenAddress,
              event: transferEventAbi,
              args: { to: row.recipientAddress },
              fromBlock,
              ...(toBlock === undefined ? {} : { toBlock }),
            });

          let from = scannedLogs.get(index) ?? startBlock;
          let match:
            Awaited<ReturnType<typeof fetchWindow>>[number] | undefined;

          // Walk in windows until the remainder fits under the provider's cap.
          // Only a bounded window pins toBlock; the window that reaches the
          // head is left open so the node resolves its own tip, since a pinned
          // number can exceed the head of a lagging node behind a load
          // balancer and be rejected outright.
          while (!match) {
            const head = boundary?.through ?? await publicClient.getBlockNumber({ cacheTime: 0 });
            const bounded = head - from >= maxBlockRange;
            if (!bounded && from > head) break;

            const logs = await fetchWindow(
              from,
              bounded ? from + maxBlockRange - 1n : boundary?.through,
            );

            match = logs.find(
              (log) =>
                log.args.value === row.amount &&
                (!boundary || (log.blockNumber != null && log.blockNumber >= from && log.blockNumber <= boundary.through)) &&
                !claimed.has(`${log.transactionHash}:${log.logIndex}`),
            );

            if (match) break;
            if (!bounded) {
              if (scanningFinalized || boundary?.closed) scannedLogs.set(index, head + 1n);
              break;
            }
            // Only a fully-scanned window may be skipped on the next pass.
            from += maxBlockRange;
            scannedLogs.set(index, from);
            checkAbort(signal);
          }

          if (match) {
            if (window) {
              const block = await publicClient.getBlock({ blockNumber: match.blockNumber! });
              if (block.hash !== match.blockHash || block.timestamp >= window.timestamp) {
                throw new Error("The token delivery block changed during observation");
              }
            }
            claimed.add(`${match.transactionHash}:${match.logIndex}`);
            delivered.push({
              index,
              row,
              transfer: {
                transactionHash: match.transactionHash!,
                blockNumber: match.blockNumber!,
                amount: match.args.value!,
                from: match.args.from!,
                to: match.args.to!,
              },
            });
          }
        }
      } catch (error) {
        // A transient RPC failure (stale head behind a load balancer, a node
        // dropping a request) must not fail the transfer: the signal is
        // already submitted and the node delivers regardless. Retry on the
        // next tick, still bounded by the deadline above.
        checkAbort(signal);
        if (error instanceof TransferTimeoutError) throw error;
        // A request the provider will reject every time must surface now
        // rather than be retried until the deadline yields a bare timeout.
        if (isPermanentRpcError(error)) throw error;
      }
    }

    for (const item of delivered) {
      checkAbort(signal);
      pending.delete(item.index);
      const alreadyReported = observed.has(item.index);
      observed.set(item.index, item.transfer);
      if (lastObservedBlock === undefined || item.transfer.blockNumber > lastObservedBlock) {
        lastObservedBlock = item.transfer.blockNumber;
      }
      if (!alreadyReported) yield item;
    }

    if (pending.size === 0 && (!window || scanningFinalized)) break;

    const finalizedThrough = finalBoundary?.through;
    if (finalizedThrough !== undefined && [...pending].every(i => {
      const cursor = (isNativeToken(transfers[i].tokenAddress) ? scanned : scannedLogs).get(i) ?? startBlock;
      return cursor > finalizedThrough;
    })) {
      throw new DeliveryWindowClosedError([...pending]);
    }
    await sleep(pollIntervalMs);
  }
  return window ? transfers.map((_, index) => observed.get(index)!) : [...observed.values()];
}

export async function* deliverySteps(
  params: Parameters<typeof pollTransfers>[0],
): AsyncGenerator<Extract<TransferStep, { step: "transfer" | "complete" }>> {
  const monitor = pollTransfers(params);
  try {
    let next = await monitor.next();
    while (!next.done) {
      yield { step: "transfer", ...next.value, total: params.transfers.length };
      next = await monitor.next();
    }
    yield { step: "complete", transfers: next.value };
  } finally {
    await monitor.return([]);
  }
}
