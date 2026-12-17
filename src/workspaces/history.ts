import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex,concatBytes,type Hex} from "viem";
import {bytes,canonicalJson,uint,utf8,type Json} from "./encoding";
import type {AuthorPolicyCheck} from "./records";
import {verifyEd25519} from "./signatures";

export interface LocalHistoryRow {recipient:string;recipientENS?:string;amount:string;tokenAddress?:string;decimals?:number;symbol?:string}
/** Structural input accepts the existing frontend record; only listed public history fields are copied. */
export interface LocalHistoryRecord {
  status:string;chainId:number;date:string;deployTxHash?:string;submitTxHash?:string;submitTxHashes?:string[];
  approveTxHash?:string;approveTxHashes?:string[];transfers?:LocalHistoryRow[];
  recipient:string;recipientENS?:string;amount:string;tokenAddress:string;tokenSymbol:string;tokenDecimals:number;
  escrowAddress?:string;quoteCommitment?:string;senderAddress?:string;
  cancelTxHash?:string;
  totalFeeUsd?:number;networkFeeUsd?:number;tokenTotalUsd?:number;transfersTotalUsd?:number;
}
export const TRANSFER_STATUSES=["pending","failed","success","cancelled"] as const;
export type TransferStatus=typeof TRANSFER_STATUSES[number];
export interface TransferRow {recipient:Hex;amount:string;tokenAddress:Hex;decimals:number;symbol:string;recipientENS?:string}
export interface TransferHistory {
  version:2;kind:"transfer";status:TransferStatus;chainId:number;deployTxHash:Hex;
  observedAt:string[];transfers:TransferRow[];approveTxHashes:Hex[];deliveryTxHashes:Hex[];
  escrowAddress?:Hex;quoteCommitment?:Hex;senderAddress?:Hex;
  cancelTxHash?:Hex;
  /** Decimal strings preserve display snapshots without non-integer canonical JSON numbers. */
  totalFeeUsd?:string;networkFeeUsd?:string;tokenTotalUsd?:string;transfersTotalUsd?:string;
}
/** One state change, signed by the member that wrote it and chained to the previous entry. */
export interface HistoryEntry {
  status:TransferStatus;at:string;authorKeyId:Hex;authorPolicyVersion:number;keyEpoch:number;
  /** Hash of the previous entry, or zero for the first. */
  prev:Hex;
  /** Hash of the canonical state this entry produced. */
  stateHash:Hex;
  signature:Hex;
}
/** Record body: current state plus every attributed change. Records written before the log have an empty one. */
export interface SignedTransferHistory {state:TransferHistory;log:HistoryEntry[]}
export interface HistoryContext {workspaceId:Hex;recordId:Hex}
export interface HistoryAuthor {signingSeed:Uint8Array;memberKeyId:Hex;authorPolicyVersion:number;keyEpoch:number}

export const MAX_HISTORY_ENTRIES=256;
const ZERO_HASH=`0x${"00".repeat(32)}` as Hex;
const HISTORY_ENTRY_DOMAIN="mirage-history-entry-v1";
const WRITE=8;

export class HistoryConflictError extends Error {constructor(message:string){super(message);this.name="HistoryConflictError";}}
function hex(value:string,length:number):Hex {const normalized=value.toLowerCase() as Hex;bytes(normalized,length);return normalized;}
const hashes=(values:(string|undefined)[])=>[...new Set(values.filter((v):v is string=>v!==undefined).map(v=>hex(v,32)))].sort();
function amount(value:string):string {
  if(!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value))throw new Error("Invalid transfer amount");
  const [whole,fraction]=value.split(".");const tail=fraction?.replace(/0+$/,"");return tail?`${whole}.${tail}`:whole;
}
const isoDate=(value:string)=>{const date=new Date(value);if(!Number.isFinite(date.getTime()))throw new Error("Invalid history date");return date.toISOString();};
const isStatus=(value:unknown):value is TransferStatus=>TRANSFER_STATUSES.includes(value as TransferStatus);
const terminal=(status:TransferStatus)=>status==="success"||status==="cancelled";
const rank=(status:TransferStatus)=>status==="pending"?0:status==="failed"?1:2;
/** Pending may fail or finish, failed may still finish, and finished states never change. */
export function canTransition(from:TransferStatus,to:TransferStatus):boolean {
  return from===to||(!terminal(from)&&rank(to)>rank(from));
}
const usdFields=["totalFeeUsd","networkFeeUsd","tokenTotalUsd","transfersTotalUsd"] as const;
export function usdSnapshot(value:number):string {
  if(typeof value!=="number"||!Number.isFinite(value)||value<0)throw new Error("Invalid history USD snapshot");
  const text=String(value);if(!text.includes("e"))return amount(text);
  const [mantissa,power]=text.split("e"),[whole,fraction=""]=mantissa.split("."),digits=whole+fraction,point=whole.length+Number(power);
  return amount(point<=0?`0.${"0".repeat(-point)}${digits}`:point>=digits.length?digits+"0".repeat(point-digits.length):`${digits.slice(0,point)}.${digits.slice(point)}`);
}
export function historyRecordId(chainId:number,deployTxHash:string):Hex {
  uint(chainId,53,1);const chain=new Uint8Array(8);new DataView(chain.buffer).setBigUint64(0,BigInt(chainId),false);
  return bytesToHex(sha256(concatBytes([chain,bytes(hex(deployTxHash,32),32)])));
}
/** Syncable once the deployment is mined. Approval and deployment steps stay local. */
export function transferHistory(record:LocalHistoryRecord):TransferHistory|null {
  if(!isStatus(record.status)||!record.deployTxHash)return null;
  const deliveries=hashes([...(record.submitTxHashes??[]),record.submitTxHash]);
  if(record.status==="success"&&!deliveries.length)return null;
  if(record.status==="cancelled"&&!record.cancelTxHash)return null;
  uint(record.chainId,53,1);
  const rows=record.transfers?.length?record.transfers:[{recipient:record.recipient,recipientENS:record.recipientENS,amount:record.amount}];
  const transfers=rows.map(row=>{
    const decimals=row.decimals??record.tokenDecimals;uint(decimals,8);
    const result:TransferRow={recipient:hex(row.recipient,20),amount:amount(row.amount),tokenAddress:hex(row.tokenAddress??record.tokenAddress,20),
      decimals,symbol:row.symbol??record.tokenSymbol};
    if(row.recipientENS)result.recipientENS=row.recipientENS;return result;
  });
  const result:TransferHistory={version:2,kind:"transfer",status:record.status,chainId:record.chainId,deployTxHash:hex(record.deployTxHash,32),
    observedAt:[isoDate(record.date)],transfers,approveTxHashes:hashes([...(record.approveTxHashes??[]),record.approveTxHash]),deliveryTxHashes:deliveries};
  if(record.escrowAddress)result.escrowAddress=hex(record.escrowAddress,20);
  if(record.quoteCommitment)result.quoteCommitment=hex(record.quoteCommitment,32);
  if(record.senderAddress)result.senderAddress=hex(record.senderAddress,20);
  if(record.cancelTxHash)result.cancelTxHash=hex(record.cancelTxHash,32);
  for(const field of usdFields)if(record[field]!==undefined)result[field]=usdSnapshot(record[field]);
  canonicalJson(result as unknown as Json);return result;
}
function equal(a:unknown,b:unknown){return canonicalJson(a as Json)===canonicalJson(b as Json);}
/** Keep every observed hash; advance status only forward; never resolve conflicting recipients/amounts/final results. */
export function mergeTransferHistory(a:TransferHistory,b:TransferHistory):TransferHistory {
  for(const field of ["version","kind","chainId","deployTxHash"] as const)
    if(a[field]!==b[field])throw new HistoryConflictError(`Transfer history conflicts on ${field}`);
  let status=a.status;
  if(canTransition(a.status,b.status))status=b.status;else if(!canTransition(b.status,a.status))throw new HistoryConflictError("Transfer history conflicts on status");
  if(a.transfers.length!==b.transfers.length)throw new HistoryConflictError("Transfer history has different transfer rows");
  const merged=structuredClone(a);merged.status=status;
  merged.transfers=a.transfers.map((row,index)=>{
    const other=b.transfers[index];
    for(const field of ["recipient","amount","tokenAddress","decimals"] as const)
      if(row[field]!==other[field])throw new HistoryConflictError(`Transfer row conflicts on ${field}`);
    const combined={...row};
    for(const field of ["symbol","recipientENS"] as const){
      if(row[field]&&other[field]&&row[field]!==other[field])throw new HistoryConflictError(`Transfer metadata conflicts on ${field}`);
      if(!combined[field]&&other[field])combined[field]=other[field];
    }
    return combined;
  });
  for(const field of ["escrowAddress","quoteCommitment","senderAddress","cancelTxHash"] as const){
    if(a[field]&&b[field]&&a[field]!==b[field])throw new HistoryConflictError(`Transfer history conflicts on ${field}`);
    if(!merged[field]&&b[field])merged[field]=b[field];
  }
  const reachesTerminalStatus = a.status !== b.status && terminal(status);
  for(const field of usdFields){
    // Older clients recorded fee estimates at deployment. A terminal
    // observation can replace the estimate or leave the final fee unknown.
    if (reachesTerminalStatus && (field === "totalFeeUsd" || field === "networkFeeUsd")) {
      const value = (a.status === status ? a : b)[field];
      if (value === undefined) delete merged[field];
      else merged[field] = value;
      continue;
    }
    if(a[field]!==undefined&&b[field]!==undefined&&a[field]!==b[field])throw new HistoryConflictError(`Transfer history conflicts on ${field}`);
    if(merged[field]===undefined&&b[field]!==undefined)merged[field]=b[field];
  }
  merged.observedAt=[...new Set([...a.observedAt,...b.observedAt])].sort();
  merged.approveTxHashes=hashes([...a.approveTxHashes,...b.approveTxHashes]);
  merged.deliveryTxHashes=hashes([...a.deliveryTxHashes,...b.deliveryTxHashes]);
  return merged;
}
function parseState(value:Json,legacy:boolean):TransferHistory {
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("Invalid transfer history");
  const v=value as unknown as TransferHistory;
  const allowed=["version","kind","status","chainId","deployTxHash","observedAt","transfers","approveTxHashes","deliveryTxHashes","escrowAddress","quoteCommitment","senderAddress","cancelTxHash",...usdFields];
  const header=legacy?(v.version as number)===1&&(v.kind as string)==="completed_transfer"&&terminal(v.status):v.version===2&&v.kind==="transfer"&&isStatus(v.status);
  if(Object.keys(v).some(k=>!allowed.includes(k))||!header||!Array.isArray(v.observedAt)||!v.observedAt.length||!Array.isArray(v.transfers)||!v.transfers.length||!Array.isArray(v.approveTxHashes)||!Array.isArray(v.deliveryTxHashes))throw new Error("Invalid transfer history schema");
  const first=v.transfers[0];
  const canonical=transferHistory({status:v.status,chainId:v.chainId,date:v.observedAt[0],deployTxHash:v.deployTxHash,submitTxHashes:v.deliveryTxHashes,approveTxHashes:v.approveTxHashes,
    recipient:first.recipient,amount:first.amount,tokenAddress:first.tokenAddress,tokenSymbol:first.symbol,tokenDecimals:first.decimals,transfers:v.transfers,
    escrowAddress:v.escrowAddress,quoteCommitment:v.quoteCommitment,senderAddress:v.senderAddress,cancelTxHash:v.cancelTxHash,
    ...Object.fromEntries(usdFields.filter(field=>v[field]!==undefined).map(field=>[field,Number(v[field])]))});
  if(!canonical)throw new Error("Transfer history is missing its status evidence");
  canonical.observedAt=[...new Set(v.observedAt.map(isoDate))].sort();
  if(!equal(canonical,legacy?{...v,version:2,kind:"transfer"}:v))throw new Error("Noncanonical transfer history");return canonical;
}
export const parseTransferHistory=(value:Json):TransferHistory=>parseState(value,false);
function parseEntry(value:Json):HistoryEntry {
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("Invalid history entry");
  const v=value as unknown as HistoryEntry;
  if(Object.keys(v).sort().join(",")!=="at,authorKeyId,authorPolicyVersion,keyEpoch,prev,signature,stateHash,status"||!isStatus(v.status)||typeof v.at!=="string"||isoDate(v.at)!==v.at)throw new Error("Invalid history entry schema");
  bytes(v.authorKeyId,32);bytes(v.prev,32);bytes(v.stateHash,32);bytes(v.signature,64);uint(v.authorPolicyVersion,53,1);uint(v.keyEpoch,32,1);
  return {status:v.status,at:v.at,authorKeyId:v.authorKeyId,authorPolicyVersion:v.authorPolicyVersion,keyEpoch:v.keyEpoch,prev:v.prev,stateHash:v.stateHash,signature:v.signature};
}
/** Records written before the log are upgraded with an empty one. */
export function parseSignedHistory(value:Json):SignedTransferHistory {
  if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("Invalid transfer history");
  const v=value as {[key:string]:Json};
  if(v.kind==="completed_transfer")return {state:parseState(value,true),log:[]};
  if(Object.keys(v).sort().join(",")!=="log,state"||!Array.isArray(v.log)||v.log.length>MAX_HISTORY_ENTRIES)throw new Error("Invalid transfer history schema");
  return {state:parseTransferHistory(v.state),log:v.log.map(parseEntry)};
}
export const historyStateHash=(state:TransferHistory):Hex=>bytesToHex(sha256(utf8(canonicalJson(state as unknown as Json))));
export function historyEntryHash(context:HistoryContext,entry:Omit<HistoryEntry,"signature">):Hex {
  const {status,at,authorKeyId,authorPolicyVersion,keyEpoch,prev,stateHash}=entry;
  return bytesToHex(sha256(utf8(canonicalJson({domain:HISTORY_ENTRY_DOMAIN,workspaceId:context.workspaceId,recordId:context.recordId,
    status,at,authorKeyId,authorPolicyVersion,keyEpoch,prev,stateHash}))));
}
/**
 * Checks every entry's signature, author capability at its policy version, chain link and status order,
 * and that the last entry produced the current state and belongs to the record's author.
 */
export function verifySignedHistory(history:SignedTransferHistory,context:HistoryContext&{authorKeyId:Hex},authorize:AuthorPolicyCheck):void {
  const {log,state}=history;if(!log.length)return;
  let prev=ZERO_HASH,status:TransferStatus|undefined;
  for(const entry of log){
    if(entry.prev!==prev)throw new Error("History log is not chained");
    if(status&&!canTransition(status,entry.status))throw new Error("History log moves status backwards");
    const hash=historyEntryHash(context,entry);
    if(!verifyEd25519(entry.signature,hash,entry.authorKeyId))throw new Error("Invalid history entry signature");
    if(!authorize(Object.freeze({workspaceId:context.workspaceId,recordId:context.recordId,type:"execution_event" as const,revision:1,
      keyEpoch:entry.keyEpoch,authorKeyId:entry.authorKeyId,authorPolicyVersion:entry.authorPolicyVersion}),WRITE))throw new Error("History entry author was not authorized");
    prev=hash;status=entry.status;
  }
  const last=log[log.length-1];
  if(last.authorKeyId!==context.authorKeyId)throw new Error("History record author did not write the last entry");
  if(last.status!==state.status||last.stateHash!==historyStateHash(state))throw new Error("History state does not match its last entry");
}
/** Merge a local observation into the remote copy and sign the change; null when nothing changed. */
export function advanceHistory(remote:SignedTransferHistory|undefined,local:TransferHistory,context:HistoryContext,author:HistoryAuthor,at:Date):SignedTransferHistory|null {
  const state=remote?mergeTransferHistory(remote.state,local):local;
  if(remote&&equal(remote.state,state))return null;
  const log=remote?.log??[];
  if(log.length>=MAX_HISTORY_ENTRIES)throw new Error("History log is full");
  if(bytesToHex(ed25519.getPublicKey(author.signingSeed))!==author.memberKeyId)throw new Error("History author does not match signing key");
  const unsigned={status:state.status,at:at.toISOString(),authorKeyId:author.memberKeyId,authorPolicyVersion:author.authorPolicyVersion,keyEpoch:author.keyEpoch,
    prev:log.length?historyEntryHash(context,log[log.length-1]):ZERO_HASH,stateHash:historyStateHash(state)};
  const signature=bytesToHex(ed25519.sign(bytes(historyEntryHash(context,unsigned)),author.signingSeed));
  return {state,log:[...log,{...unsigned,signature}]};
}
/** A newer copy must keep the older log as its prefix and include the older state. */
export function mergeSignedHistory(older:SignedTransferHistory,newer:SignedTransferHistory):SignedTransferHistory {
  if(newer.log.length<older.log.length||older.log.some((entry,index)=>!equal(entry,newer.log[index])))throw new HistoryConflictError("History log was rewritten");
  if(!equal(mergeTransferHistory(newer.state,older.state),newer.state))throw new HistoryConflictError("History state dropped earlier changes");
  return newer;
}
