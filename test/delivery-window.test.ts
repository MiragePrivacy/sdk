import { describe, expect, it, vi } from "vitest";
import { toFunctionSelector, toHex } from "viem";
import { observeTransferDelivery, DeliveryWindowClosedError, NATIVE_TOKEN_ADDRESS } from "../src/index.js";
import { pollTransfers } from "../src/internal/poll.js";
import type { TransferRow } from "../src/types.js";

const token = "0x0000000000000000000000000000000000000011" as const;
const recipient = "0x0000000000000000000000000000000000000022" as const;
const escrow = "0x0000000000000000000000000000000000000033" as const;
const transfer = { tokenAddress: token, recipientAddress: recipient, amount: 10n } satisfies TransferRow;
const deployHash = toHex(99n, { size: 32 });
const mapping = {
  [toFunctionSelector("paymentDeadline()")]: "0x11",
  [toFunctionSelector("paymentBlockDeadline()")]: "0xaabbccddee",
};

function history(head: bigint, timestamp: bigint, lastBlock: bigint, delivered: bigint[]) {
  const block = (number: bigint) => ({
    number, hash: toHex(number, { size: 32 }), timestamp: number * 12n,
    transactions: delivered.includes(number) ? [{ hash: toHex(number), from: escrow, to: recipient, value: 10n }] : [],
  });
  const call = vi.fn(async ({ data }: { data: string }) => {
    if (data !== mapping[toFunctionSelector("paymentDeadline()")] &&
        data !== mapping[toFunctionSelector("paymentBlockDeadline()")]) throw Error("wrong escrow selector");
    return { data: toHex(data === "0x11" ? timestamp : lastBlock, { size: 32 }) };
  });
  const getLogs = vi.fn(async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
    delivered.filter(n => n >= fromBlock && n <= toBlock).map(n => ({
      blockNumber: n, blockHash: toHex(n, { size: 32 }), transactionHash: toHex(n), logIndex: 0, args: { value: 10n, from: escrow, to: recipient },
    })));
  const getBlock = vi.fn(async ({ blockNumber }: { blockNumber?: bigint }) => block(blockNumber ?? head));
  const getTransactionReceipt = vi.fn(async ({ hash }: { hash: string }) => hash === deployHash ? {
    status: "success", transactionHash: deployHash, blockNumber: 99n, blockHash: toHex(99n, { size: 32 }), contractAddress: escrow,
  } : { status: "success", transactionHash: hash, blockNumber: BigInt(hash), blockHash: toHex(BigInt(hash), { size: 32 }) });
  return { call, getBlock, getLogs, getTransactionReceipt };
}

describe("escrow delivery observation", () => {
  it.each([token, NATIVE_TOKEN_ADDRESS])("finds historical delivery in the final eligible block (%s)", async tokenAddress => {
    const client = history(104n, 1237n, 103n, [103n, 104n]);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("observer made an API request"));
    try {
      const steps = [];
      for await (const event of observeTransferDelivery({ escrowAddress: escrow, deployHash, selectorMapping: mapping,
        publicClient: client as any, transfers: [{ ...transfer, tokenAddress }], fromBlock: 100n })) steps.push(event);
      expect(steps).toMatchObject([{ step: "transfer", transfer: { blockNumber: 103n } }, { step: "complete" }]);
      expect([...new Set(client.call.mock.calls.map(([call]) => call.data))].sort()).toEqual(Object.values(mapping).sort());
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });

  it.each([token, NATIVE_TOKEN_ADDRESS])("returns on-time partial progress before reporting missed rows (%s)", async tokenAddress => {
    // At H=104, block 102's timestamp equals the deadline. The two identical
    // rows can claim only one of the two transfers, the one in block 101.
    const client = history(104n, 1224n, 110n, [101n, 102n]);
    const row = { ...transfer, tokenAddress };
    const observer = observeTransferDelivery({ publicClient: client as any, escrowAddress: escrow, deployHash, selectorMapping: mapping,
      transfers: [row, row], fromBlock: 100n });
    await expect(observer.next()).resolves.toMatchObject({ value: { step: "transfer", index: 0, transfer: { blockNumber: 101n } } });
    const error = await observer.next().catch(e => e);
    expect(error).toBeInstanceOf(DeliveryWindowClosedError);
    expect(error).toMatchObject({ code: "DELIVERY_WINDOW_CLOSED", pendingRows: [1] });
  });

  it.each([token, NATIVE_TOKEN_ADDRESS])("excludes the deployment block even when the saved cursor came from before it (%s)", async tokenAddress => {
    const client = history(104n, 1237n, 103n, [98n, 99n]);
    const monitor = observeTransferDelivery({ escrowAddress: escrow, deployHash, selectorMapping: mapping,
      publicClient: client as any, transfers: [{ ...transfer, tokenAddress }], fromBlock: 96n });
    await expect(monitor.next()).rejects.toMatchObject({ code: "DELIVERY_WINDOW_CLOSED", pendingRows: [0] });
  });

  it("assigns each finalized delivery to the same original row when two rows are identical", async () => {
    const client = history(104n, 2000n, 103n, [101n]);
    let finalized = false;
    const blockReader = client.getBlock.getMockImplementation()!;
    client.getBlock.mockImplementation(async (arg: { blockNumber?: bigint; blockTag?: string }) =>
      blockReader(arg.blockTag === "finalized" ? { blockNumber: finalized ? 104n : 102n } : arg));
    const monitor = pollTransfers({ publicClient: client as any, transfers: [transfer, transfer],
      window: { firstBlock: 100n, timestamp: 2000n, lastBlock: 103n }, pollIntervalMs: 0 });
    await expect(monitor.next()).resolves.toMatchObject({ value: { index: 0 } });
    finalized = true;
    await expect(monitor.next()).rejects.toMatchObject({ code: "DELIVERY_WINDOW_CLOSED", pendingRows: [1] });
  });

  it("rescans every row after finality, including an earlier observation removed by a reorg", async () => {
    const other = { ...transfer, recipientAddress: escrow };
    const client = history(104n, 2000n, 103n, []);
    let finalized = false;
    const blockReader = client.getBlock.getMockImplementation()!;
    client.getBlock.mockImplementation(async (arg: { blockNumber?: bigint; blockTag?: string }) =>
      blockReader(arg.blockTag === "finalized" ? { blockNumber: finalized ? 104n : 102n } : arg));
    client.getLogs.mockImplementation(async (arg: any) => {
      const expected = finalized ? escrow : recipient;
      return arg.args.to === expected ? [{ blockNumber: 101n, blockHash: toHex(101n, { size: 32 }), transactionHash: toHex(finalized ? 11n : 10n), logIndex: 0,
        args: { value: 10n, from: token, to: expected } }] : [];
    });
    const monitor = pollTransfers({ publicClient: client as any, transfers: [transfer, other], fromBlock: 96n,
      window: { firstBlock: 100n, timestamp: 2000n, lastBlock: 103n }, pollIntervalMs: 0 });
    await expect(monitor.next()).resolves.toMatchObject({ value: { index: 0 } });
    finalized = true;
    await expect(monitor.next()).resolves.toMatchObject({ value: { index: 1 } });
    await expect(monitor.next()).rejects.toMatchObject({ code: "DELIVERY_WINDOW_CLOSED", pendingRows: [0] });
  });

  it.each([token, NATIVE_TOKEN_ADDRESS])("retries when candidate evidence names another block (%s)", async tokenAddress => {
    const client = history(104n, 1237n, 103n, [103n]);
    if (tokenAddress === token) {
      const logs = client.getLogs.getMockImplementation()!;
      client.getLogs.mockImplementationOnce(async arg => (await logs(arg)).map(log => ({ ...log, blockHash: toHex(104n, { size: 32 }) })));
    } else {
      const receipt = client.getTransactionReceipt.getMockImplementation()!;
      client.getTransactionReceipt.mockImplementationOnce(async arg => ({ ...await receipt(arg), blockNumber: 104n }));
    }
    const monitor = pollTransfers({ publicClient: client as any, transfers: [{ ...transfer, tokenAddress }],
      window: { firstBlock: 100n, timestamp: 1237n, lastBlock: 103n }, pollIntervalMs: 0 });
    await expect(monitor.next()).resolves.toMatchObject({ value: { transfer: { blockNumber: 103n } } });
    expect(tokenAddress === token ? client.getLogs : client.getTransactionReceipt).toHaveBeenCalledTimes(2);
  });

  it.each([token, NATIVE_TOKEN_ADDRESS])("confirms the replacement payment when all tip observations are orphaned (%s)", async tokenAddress => {
    const payments = [101n];
    const client = history(102n, 2000n, 110n, payments);
    const blockReader = client.getBlock.getMockImplementation()!;
    let finalized = 100n;
    client.getBlock.mockImplementation(async (arg: { blockNumber?: bigint; blockTag?: string }) =>
      blockReader(arg.blockTag === "finalized" ? { blockNumber: finalized } : arg));

    const monitor = pollTransfers({ publicClient: client as any, transfers: [{ ...transfer, tokenAddress }],
      window: { firstBlock: 100n, timestamp: 2000n, lastBlock: 110n }, pollIntervalMs: 0 });
    await expect(monitor.next()).resolves.toMatchObject({ done: false, value: { transfer: { blockNumber: 101n } } });
    // The replacement payment settles before the window closes. Only its hash
    // should be used for a permanent success or saved receipt link.
    payments.splice(0, 1, 102n);
    finalized = 102n;
    await expect(monitor.next()).resolves.toMatchObject({ done: true, value: [{ blockNumber: 102n, transactionHash: toHex(102n) }] });
  });

  it("keeps polling after every provisional payment disappears and reports the missed row at cutoff", async () => {
    const payments = [101n];
    const client = history(104n, 2000n, 105n, payments);
    const blockReader = client.getBlock.getMockImplementation()!;
    let finalized = 100n;
    client.getBlock.mockImplementation(async (arg: { blockNumber?: bigint; blockTag?: string }) =>
      blockReader(arg.blockTag === "finalized" ? { blockNumber: finalized } : arg));
    const monitor = pollTransfers({ publicClient: client as any, transfers: [transfer],
      window: { firstBlock: 100n, timestamp: 2000n, lastBlock: 105n }, pollIntervalMs: 0 });
    await expect(monitor.next()).resolves.toMatchObject({ done: false, value: { index: 0 } });
    payments.length = 0;
    finalized = 103n;
    const logs = client.getLogs.getMockImplementation()!;
    client.getLogs.mockImplementation(async arg => {
      const result = await logs(arg);
      // Advance the finalized head after the earlier range was read empty.
      finalized = 105n;
      return result;
    });
    await expect(monitor.next()).rejects.toMatchObject({ code: "DELIVERY_WINDOW_CLOSED", pendingRows: [0] });
    expect(client.getLogs).toHaveBeenLastCalledWith(expect.objectContaining({ fromBlock: 104n, toBlock: 105n }));
  });

  it("retries an unread log range instead of calling it expired", async () => {
    const client = history(104n, 1500n, 103n, [103n]);
    client.getLogs.mockRejectedValueOnce(new Error("RPC offline"));
    const monitor = pollTransfers({ publicClient: client as any, transfers: [transfer], fromBlock: 100n,
      window: { firstBlock: 100n, timestamp: 1500n, lastBlock: 103n }, pollIntervalMs: 0 });
    await expect(monitor.next()).resolves.toMatchObject({ value: { transfer: { blockNumber: 103n } } });
    expect(client.getLogs).toHaveBeenCalledTimes(2);
  });

  it("waits for the chain and can be aborted even if the local wall clock has passed the escrow timestamp", async () => {
    const client = history(100n, 1212n, 101n, []);
    const controller = new AbortController();
    client.getLogs.mockImplementationOnce(async () => { controller.abort(); return []; });
    const monitor = pollTransfers({ publicClient: client as any, transfers: [transfer], fromBlock: 100n,
      window: { firstBlock: 100n, timestamp: 1212n, lastBlock: 101n }, pollIntervalMs: 0, signal: controller.signal });
    await expect(monitor.next()).rejects.toMatchObject({ code: "TRANSFER_ABORTED" });
  });

  it("never infers a deadline when a plaintext deployment lacks the getters", async () => {
    const client = history(104n, 1237n, 103n, []);
    client.call.mockResolvedValue({ data: "0x" });
    const observer = observeTransferDelivery({
      publicClient: client as any, escrowAddress: escrow, deployHash, transfers: [transfer],
    });
    await expect(observer.next()).rejects.toThrow(/zero data|returned no data|size of .* is too small/i);
    expect(client.getLogs).not.toHaveBeenCalled();
  });

  it("does not turn a missing selector or a failed getter into a closed window", async () => {
    const client = history(104n, 1237n, 103n, []);
    const observe = (selectorMapping: Record<string, string>) => observeTransferDelivery({
      publicClient: client as any, escrowAddress: escrow, deployHash, selectorMapping, transfers: [transfer], fromBlock: 100n,
    }).next();
    await expect(observe({})).rejects.toMatchObject({ code: "CONTRACT_ERROR" });
    client.call.mockRejectedValueOnce(new Error("provider offline"));
    await expect(observe(mapping)).rejects.toThrow("provider offline");
    expect(client.getLogs).not.toHaveBeenCalled();
  });
});
