import {describe,it,expect} from "vitest";
import {createHash} from "node:crypto";
import type {Hex} from "viem";
import vectors from "./fixtures/workspaces.json";
import {advanceHistory,canTransition,historyRecordId,mergeSignedHistory,mergeTransferHistory,parseSignedHistory,parseTransferHistory,transferHistory,verifySignedHistory,type HistoryContext,type LocalHistoryRecord,type SignedTransferHistory} from "../src/workspaces/history";
import {deriveMemberKeys,type MemberKeys} from "../src/workspaces/keys";
import type {AuthorPolicyCheck} from "../src/workspaces/records";
import type {Json} from "../src/workspaces/encoding";
const hash=(n:string)=>`0x${n.repeat(64)}`;
const address=(n:string)=>`0x${n.repeat(40)}`;
const local=():LocalHistoryRecord=>({status:"success",chainId:31337,date:"2026-09-10T12:00:00Z",deployTxHash:hash("a"),submitTxHashes:[hash("b")],recipient:address("c"),amount:"1.5000",tokenAddress:address("d"),tokenSymbol:"TEST",tokenDecimals:18});
const state=(patch:Partial<LocalHistoryRecord>={})=>transferHistory({...local(),...patch})!;
const alice=deriveMemberKeys(vectors.unlock[0].signature as Hex),bob=deriveMemberKeys(vectors.unlock[1].signature as Hex);
const context:HistoryContext={workspaceId:`0x${"11".repeat(16)}`,recordId:historyRecordId(31337,hash("a"))};
const author=(keys:MemberKeys,authorPolicyVersion=1)=>({signingSeed:keys.signingSeed,memberKeyId:keys.memberKeyId,authorPolicyVersion,keyEpoch:1});
const members=(...keys:MemberKeys[]):AuthorPolicyCheck=>(header,capability)=>capability===8&&keys.some(key=>key.memberKeyId===header.authorKeyId);
const at=(minute:number)=>new Date(Date.UTC(2026,8,10,12,minute));
function lifecycle():SignedTransferHistory {
  const pending=advanceHistory(undefined,state({status:"pending",submitTxHashes:[]}),context,author(alice),at(0))!;
  return advanceHistory(pending,state(),context,author(bob),at(5))!;
}
const verify=(history:SignedTransferHistory,writer:MemberKeys=bob,authorize=members(alice,bob))=>verifySignedHistory(history,{...context,authorKeyId:writer.memberKeyId},authorize);

describe("transfer history",()=>{
  it("preserves finite USD display snapshots as canonical decimal strings",()=>{
    const body=state({totalFeeUsd:0.1234567,networkFeeUsd:0,tokenTotalUsd:1e-7,transfersTotalUsd:1e21});
    expect(body).toMatchObject({totalFeeUsd:"0.1234567",networkFeeUsd:"0",tokenTotalUsd:"0.0000001",transfersTotalUsd:"1000000000000000000000"});
    expect(parseTransferHistory(body as unknown as Json)).toEqual(body);
    expect(mergeTransferHistory(state(),body)).toEqual(body);
    expect(()=>mergeTransferHistory(body,{...body,totalFeeUsd:"2"})).toThrow("totalFeeUsd");
    for(const totalFeeUsd of [NaN,Infinity,-1])expect(()=>state({totalFeeUsd})).toThrow("USD snapshot");
    expect(()=>parseTransferHistory({...body,totalFeeUsd:"0.12345670"} as unknown as Json)).toThrow("Noncanonical");
  });
  it.each(["pending", "failed"] as const)("reconciles %s deployment fees with the final observation in either order", status => {
    const deployment = state({status, submitTxHashes: [], totalFeeUsd: 2, networkFeeUsd: 1});
    const outcomes = [
      state({totalFeeUsd: 3, networkFeeUsd: 0}),
      state({status: "cancelled", submitTxHashes: [], cancelTxHash: hash("f"), totalFeeUsd: 3, networkFeeUsd: 0}),
    ];
    for (const outcome of outcomes) {
      expect(mergeTransferHistory(deployment, outcome)).toEqual(outcome);
      expect(mergeTransferHistory(outcome, deployment)).toEqual(outcome);
      expect(() => mergeTransferHistory(outcome, {...outcome, networkFeeUsd: "5"})).toThrow("networkFeeUsd");
      for (const field of ["tokenTotalUsd", "transfersTotalUsd"] as const) {
        expect(() => mergeTransferHistory({...deployment, [field]: "2"}, {...outcome, [field]: "3"})).toThrow(field);
      }
    }
    expect(() => mergeTransferHistory(deployment, {...deployment, totalFeeUsd: "5"})).toThrow("totalFeeUsd");
  });
  it("syncs from the mined deployment onward and never copies resumable secrets",()=>{
    const record={...local(),blindingScalar:"secret",sealedPricingAuthorization:"secret",approval:{signature:"secret"},selectorMapping:{secret:"secret"},seed:"secret",transfers:[{recipient:address("c"),amount:"1.5000",blindingScalar:"secret"}]};
    const safe=transferHistory(record)!;
    expect(JSON.stringify(safe)).not.toContain("secret");expect(safe.transfers[0].amount).toBe("1.5");
    for(const status of ["pending","failed"])expect(transferHistory({...record,status,submitTxHashes:[]})?.status).toBe(status);
    for(const status of ["approve","deploy","unknown"])expect(transferHistory({...record,status})).toBeNull();
    expect(transferHistory({...record,submitTxHashes:[]})).toBeNull();
    expect(transferHistory({...record,status:"cancelled"})).toBeNull();
    expect(transferHistory({...record,deployTxHash:undefined})).toBeNull();
    expect(parseTransferHistory(safe as unknown as Json)).toEqual(safe);
  });
  it("uses the fixed uint64 chain and deploy hash import ID encoding",()=>{
    const chain=Buffer.alloc(8);chain.writeBigUInt64BE(31337n);
    const expected=`0x${createHash("sha256").update(chain).update(Buffer.from("a".repeat(64),"hex")).digest("hex")}`;
    expect(historyRecordId(31337,hash("a"))).toBe(expected);
    expect(historyRecordId(31337,hash("A"))).toBe(expected);
    expect(historyRecordId(1,hash("a"))).not.toBe(expected);
  });
  it("moves status only forward and never between final outcomes",()=>{
    const pending=state({status:"pending",submitTxHashes:[]}),failed=state({status:"failed",submitTxHashes:[]});
    const cancelled=state({status:"cancelled",submitTxHashes:[],cancelTxHash:hash("f")});
    expect(mergeTransferHistory(pending,state()).status).toBe("success");
    expect(mergeTransferHistory(state(),pending).status).toBe("success");
    expect(mergeTransferHistory(pending,failed).status).toBe("failed");
    expect(mergeTransferHistory(failed,cancelled).status).toBe("cancelled");
    expect(()=>mergeTransferHistory(state(),cancelled)).toThrow("status");
    expect(canTransition("success","pending")).toBe(false);expect(canTransition("failed","pending")).toBe(false);
  });
  it("merges missing metadata and every observed hash without dropping either copy",()=>{
    const a=state();
    const b=state({date:"2026-09-10T12:01:00Z",submitTxHashes:[hash("e")],approveTxHashes:[hash("f")],escrowAddress:address("a")});
    const merged=mergeTransferHistory(a,b);
    expect(merged.deliveryTxHashes).toEqual([hash("b"),hash("e")]);expect(merged.approveTxHashes).toEqual([hash("f")]);
    expect(merged.observedAt).toHaveLength(2);expect(merged.escrowAddress).toBe(address("a"));
    expect(mergeTransferHistory(b,a)).toEqual(merged);expect(mergeTransferHistory(merged,a)).toEqual(merged);
  });
  it("refuses conflicting amounts, destinations and commitments",()=>{
    const a=state({quoteCommitment:hash("1")});
    for(const patch of [{amount:"2"},{recipient:address("a")},{quoteCommitment:hash("2")},{deployTxHash:hash("f")}])expect(()=>mergeTransferHistory(a,state(patch))).toThrow("conflict");
    expect(()=>parseTransferHistory({...a,status:"approve"} as unknown as Json)).toThrow();
    expect(()=>parseTransferHistory({...a,blindingScalar:"secret"} as unknown as Json)).toThrow();
  });
  it("reads completed records written before the log",()=>{
    const legacy={...state(),version:1,kind:"completed_transfer"};
    expect(parseSignedHistory(legacy as unknown as Json)).toEqual({state:state(),log:[]});
    expect(()=>parseSignedHistory({...legacy,status:"pending",deliveryTxHashes:[]} as unknown as Json)).toThrow();
  });
});

describe("signed history log",()=>{
  it("attributes every change to its author and round-trips",()=>{
    const history=lifecycle();
    expect(history.log.map(entry=>[entry.status,entry.authorKeyId,entry.at])).toEqual([
      ["pending",alice.memberKeyId,at(0).toISOString()],["success",bob.memberKeyId,at(5).toISOString()]]);
    expect(history.state.status).toBe("success");
    expect(parseSignedHistory(JSON.parse(JSON.stringify(history)))).toEqual(history);
    expect(()=>verify(history)).not.toThrow();
  });
  it("replaces provisional fees with a signed final observation and permits later fee enrichment", () => {
    const estimate = state({status: "pending", submitTxHashes: [], totalFeeUsd: 2, networkFeeUsd: 1});
    const pending = advanceHistory(undefined, estimate, context, author(alice), at(0))!;
    const settled = state({totalFeeUsd: 3});
    const completed = advanceHistory(pending, settled, context, author(bob), at(1))!;

    expect(completed.state).toEqual(settled);
    expect(completed.state).not.toHaveProperty("networkFeeUsd");
    expect(() => verify(completed)).not.toThrow();
    expect(mergeSignedHistory(pending, completed)).toBe(completed);
    expect(advanceHistory(completed, estimate, context, author(alice), at(2))).toBeNull();

    const actual = state({totalFeeUsd: 3, networkFeeUsd: 0});
    const enriched = advanceHistory(completed, actual, context, author(alice), at(3))!;
    expect(() => verify(enriched, alice)).not.toThrow();
    expect(mergeSignedHistory(completed, enriched)).toBe(enriched);
    expect(advanceHistory(enriched, actual, context, author(bob), at(4))).toBeNull();
    expect(() => advanceHistory(enriched, state({networkFeeUsd: 2}), context, author(bob), at(5))).toThrow("networkFeeUsd");
  });
  it("logs metadata-only changes and skips unchanged uploads",()=>{
    const history=lifecycle();
    expect(advanceHistory(history,state(),context,author(alice),at(9))).toBeNull();
    const next=advanceHistory(history,state({approveTxHashes:[hash("e")]}),context,author(alice),at(9))!;
    expect(next.log).toHaveLength(3);expect(next.log[2]).toMatchObject({status:"success",authorKeyId:alice.memberKeyId});
    expect(()=>verify(next,alice)).not.toThrow();
  });
  it("rejects a state the last entry did not sign",()=>{
    const history=lifecycle();
    expect(()=>verify({...history,state:state({approveTxHashes:[hash("e")]})})).toThrow("state");
  });
  it("rejects forged, reordered or truncated-in-the-middle entries",()=>{
    const history=lifecycle();
    expect(()=>verify({...history,log:[{...history.log[0],authorKeyId:bob.memberKeyId},history.log[1]]})).toThrow();
    expect(()=>verify({...history,log:[{...history.log[0],status:"failed"},history.log[1]]})).toThrow();
    expect(()=>verify({...history,log:[history.log[1]]})).toThrow("chained");
    expect(()=>verify({...history,log:[history.log[1],history.log[0]]})).toThrow("chained");
  });
  it("requires the record writer to be the last entry's author",()=>{
    expect(()=>verify(lifecycle(),alice)).toThrow("last entry");
  });
  it("rejects entries from authors without write access at their policy version",()=>{
    expect(()=>verify(lifecycle(),bob,members(bob))).toThrow("not authorized");
  });
  it("refuses a status that moves backwards",()=>{
    const history=lifecycle();
    expect(()=>advanceHistory(history,state({status:"cancelled",submitTxHashes:[],cancelTxHash:hash("f")}),context,author(alice),at(9))).toThrow("status");
  });
  it("accepts newer copies only when they extend the older log",()=>{
    const pending=advanceHistory(undefined,state({status:"pending",submitTxHashes:[]}),context,author(alice),at(0))!;
    const history=advanceHistory(pending,state(),context,author(bob),at(5))!;
    expect(mergeSignedHistory(pending,history)).toBe(history);
    const rewritten=advanceHistory(undefined,state(),context,author(bob),at(5))!;
    expect(()=>mergeSignedHistory(pending,rewritten)).toThrow("rewritten");
    expect(()=>mergeSignedHistory(history,pending)).toThrow("rewritten");
  });
});
