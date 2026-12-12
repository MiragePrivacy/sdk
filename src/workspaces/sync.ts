import type {Hex} from "viem";
import {ApiError} from "../errors.js";
import type {Json} from "./encoding";
import {WorkspaceClient,type PolicyResponse,type RecordRow} from "./client";
import {HistoryConflictError,advanceHistory,historyRecordId,parseSignedHistory,parseTransferHistory,transferHistory,verifySignedHistory,type LocalHistoryRecord,type SignedTransferHistory,type TransferHistory} from "./history";
import {openRecord,sealRecord,type AuthorPolicyCheck} from "./records";
import {policyAuthorCheck} from "./policy";
import type {MemberKeys} from "./keys";

export interface SyncCheckpoint {cursor?:string;grantedEpochs:number[]}
export interface SyncedHistory {recordId:Hex;revision:number;body:SignedTransferHistory}
/** Both verified, allowlisted copies are retained for an explicit device-local decision. */
export class HistoryUploadConflict extends HistoryConflictError {
  constructor(readonly recordId:Hex,readonly local:TransferHistory,readonly remote:TransferHistory) {
    super("Transfer history differs from the synced copy");
  }
}
/** Commit decrypted history and its cursor atomically; namespace by API, workspace and member key. */
export interface HistorySyncStore {
  checkpoint():Promise<SyncCheckpoint>;
  commit(records:SyncedHistory[],checkpoint:SyncCheckpoint):Promise<void>;
}
export interface HistorySyncOptions {
  client:WorkspaceClient;
  workspaceId:Hex;
  memberKeys:MemberKeys;
  /** Authenticate envelopes against this policy before returning memory-only content keys. */
  loadKeys:(policy:PolicyResponse)=>Promise<ReadonlyMap<number,Uint8Array>>;
  /** Clock for history entry timestamps. */
  now?:()=>Date;
}
/** Transfer-history uploads from the mined deployment onward. Durable enqueue/retry is supplied by the frontend outbox. */
export class HistorySync {
  constructor(private readonly options:HistorySyncOptions){}
  private async open(row:RecordRow,authorize:AuthorPolicyCheck,keys:ReadonlyMap<number,Uint8Array>):Promise<SignedTransferHistory> {
    const {record}=row;
    if(record.type!=="execution_event")throw new Error("History record has a different type");
    const key=keys.get(record.keyEpoch);if(!key)throw new Error("History epoch is not granted");
    const body=parseSignedHistory(await openRecord(record,key,authorize));
    if(historyRecordId(body.state.chainId,body.state.deployTxHash)!==record.recordId)throw new Error("History import ID does not match deployment");
    verifySignedHistory(body,{workspaceId:record.workspaceId,recordId:record.recordId,authorKeyId:record.authorKeyId},authorize);
    return body;
  }
  async importLocal(record:LocalHistoryRecord):Promise<RecordRow|null> {
    const body=transferHistory(record);return body?this.upload(body):null;
  }
  async upload(input:TransferHistory):Promise<RecordRow> {
    const original=parseTransferHistory(input as unknown as Json);
    const recordId=historyRecordId(original.chainId,original.deployTxHash);
    const {client,workspaceId,memberKeys}=this.options;
    for(let attempt=0;attempt<4;attempt++) {
      try {
        let existing:RecordRow|null=null;
        try{existing=await client.record(workspaceId,recordId,true);}catch(error){if(!(error instanceof ApiError&&error.statusCode===404))throw error;}
        const policy=await client.policy(workspaceId);const keys=await this.options.loadKeys(policy);
        const {keyEpoch,policyVersion}=policy.policy;
        const currentKey=keys.get(keyEpoch);if(!currentKey)throw new Error("Current workspace content key unavailable");
        const remote=existing?await this.open(existing,policyAuthorCheck(policy.ops),keys):undefined;
        let body:SignedTransferHistory|null;
        try{
          body=advanceHistory(remote,original,{workspaceId,recordId},
            {signingSeed:memberKeys.signingSeed,memberKeyId:memberKeys.memberKeyId,authorPolicyVersion:policyVersion,keyEpoch},this.options.now?.()??new Date());
        }catch(error){
          if(error instanceof HistoryConflictError&&remote)throw new HistoryUploadConflict(recordId,original,remote.state);
          throw error;
        }
        if(!body)return existing!;
        const encrypted=await sealRecord({workspaceId,recordId,type:"execution_event",revision:(existing?.record.revision??0)+1,
          keyEpoch,authorPolicyVersion:policyVersion,authorKeyId:memberKeys.memberKeyId},body as unknown as Json,currentKey,memberKeys.signingSeed);
        return await client.put(encrypted,existing?.record.revision??0);
      } catch(error) {
        if(attempt===3||!(error instanceof ApiError)||![409,412].includes(error.statusCode))throw error;
      }
    }
    throw new Error("History update could not settle");
  }
  async pull(store:HistorySyncStore):Promise<void> {
    const {client,workspaceId}=this.options;
    const policy=await client.policy(workspaceId);const keys=await this.options.loadKeys(policy);
    const grantedEpochs=[...keys.keys()].sort((a,b)=>a-b);const saved=await store.checkpoint();
    let policyHead=policy.policy.headHash;
    // Newly granted history must be visited even if earlier ciphertext was skipped.
    let cursor=grantedEpochs.some(epoch=>!saved.grantedEpochs.includes(epoch))?undefined:saved.cursor;
    for(let pageCount=0;pageCount<1000;pageCount++) {
      const page=await client.records(workspaceId,cursor,"execution_event",policyHead);
      // A concurrent policy update may have introduced authors or new epochs.
      const current=await client.policy(workspaceId);const currentKeys=await this.options.loadKeys(current);
      policyHead=current.policy.headHash;
      const records:SyncedHistory[]=[];
      let authorize:AuthorPolicyCheck|undefined;
      for(const row of page.records) {
        if(!currentKeys.has(row.record.keyEpoch))continue;
        authorize??=policyAuthorCheck(current.ops);
        records.push({recordId:row.record.recordId,revision:row.record.revision,body:await this.open(row,authorize,currentKeys)});
      }
      await store.commit(records,{cursor:page.nextCursor,grantedEpochs});cursor=page.nextCursor;
      if(!page.hasMore)return;
    }
    // The committed cursor lets the next polling cycle continue large histories.
  }
}
