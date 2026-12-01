import Fastify from 'fastify';
import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {sealEvidence} from '../../scripts/evidence.js';
import {SimulationSession} from '../worker/src/simulation.js';
import {createDecisionEngine,type DecisionEngine} from './ai-decision.js';
import {registerLiveRoutes} from './live-routes.js';
import {registerChatRoutes,type ChatModel} from './chat.js';
import type {LiveSource} from '../../packages/shared/src/live.js';

export interface ChatOptions {model:ChatModel|null;allowWrites:boolean;turnTimeoutMs?:number}

export function createApp(options:{origin?:string;buildSha?:string;intervalMs?:number;decision?:DecisionEngine;live?:(LiveSource&{close?:()=>void})|null;chat?:ChatOptions|null}={}){
 const origin=options.origin??'http://localhost:3100';
 const decision=options.decision??createDecisionEngine({adapter:null,provider:'sub2api',model:null});
 const app=Fastify({logger:false,bodyLimit:16384});
 const sessions=new Map<string,{token:string;session:SimulationSession;running:boolean;createdAt:number}>();
 const demo=new SimulationSession('judge-synthetic');
 const state=(entry:{session:SimulationSession;running:boolean})=>({...entry.session.getState(),running:entry.running,buildSha:options.buildSha??null});
 const fail=(reply:any,code:string,message:string,status=400)=>reply.code(status).send({code,message,retryable:false});
 const get=(request:any,reply:any)=>{const entry=sessions.get(request.params.id);if(!entry){fail(reply,'NOT_FOUND','Synthetic session not found',404);return null;}const supplied=String(request.headers.authorization??'').replace(/^Bearer /,'');const a=Buffer.from(supplied),b=Buffer.from(entry.token);if(a.length!==b.length||!timingSafeEqual(a,b)){fail(reply,'UNAUTHORIZED','A scoped synthetic session token is required',401);return null;}return entry;};
 app.addHook('onRequest',async(req,reply)=>{reply.header('X-Content-Type-Options','nosniff').header('Referrer-Policy','no-referrer');if(req.method!=='GET'&&req.method!=='HEAD'&&req.headers.origin!==origin)return fail(reply,'ORIGIN_REJECTED','Same-origin request required',403);});
 app.setErrorHandler((error,_req,reply)=>{const m=error instanceof Error?error.message:'';const code=/^[A-Z][A-Z0-9_]{2,80}$/.test(m)?m:'REQUEST_FAILED';reply.code(code.includes('VERSION')?409:400).send({code,message:code==='REQUEST_FAILED'?'Request failed; no live action was performed':code,retryable:false});});
 // Live view: read-only routes over what the agent processes write. The server itself never signs or broadcasts.
 // The chat reads the same live state; its writes only tighten the owner's overlay, and only when allowWrites is on.
 if(options.live){const live=options.live,chat=options.chat??null;app.register(async(instance)=>{await registerLiveRoutes(instance,live);if(chat)await registerChatRoutes(instance,{source:live,model:chat.model,allowWrites:chat.allowWrites,turnTimeoutMs:chat.turnTimeoutMs});});app.addHook('onClose',async()=>live.close?.());}
 app.get('/api/health',async()=>{const info=decision.info();return {status:'ok',dataMode:'SIMULATION',chainId:177,buildSha:options.buildSha??null,liveFundsEnabled:false,model:info.status==='CONFIGURED'?{status:'CONFIGURED',provider:info.provider,name:info.model,role:'ADVISORY_DECISION_ENGINE'}:'NOT_CONFIGURED',database:'NOT_CONNECTED_TO_DEMO',worker:'SYNTHETIC_PROCESS_LOCAL',browserAcceptance:'NOT_RUN'};});
 app.get('/api/demo',async()=>state({session:demo,running:false}));
 app.get('/api/demo/decision',async(req)=>decision.decide('demo',req.ip,await demo.decisionInput()));
 app.get('/api/demo/evidence',async()=>sealEvidence({schemaVersion:'hsk-local-evidence/1',dataMode:'SIMULATION',realTransactionHashes:[],buildSha:options.buildSha??null,state:state({session:demo,running:false})}));
 app.post('/api/simulations',async(_req,reply)=>{for(const[id,e]of sessions)if(Date.now()-e.createdAt>3600000)sessions.delete(id);if(sessions.size>=100)return fail(reply,'CAPACITY','Try later',429);const id=randomUUID(),token=randomBytes(32).toString('hex'),session=new SimulationSession(id);sessions.set(id,{token,session,running:false,createdAt:Date.now()});return reply.code(201).send({id,token,state:state({session,running:false})});});
 app.get('/api/simulations/:id',async(req,reply)=>(get(req,reply) ? state(sessions.get((req.params as any).id)!) : undefined));
 app.post<{Params:{id:string}}>('/api/simulations/:id/decision',async(req,reply)=>{const e=get(req,reply);if(!e)return;const result=await decision.decide(req.params.id,req.ip,await e.session.decisionInput());if(!result.cached)e.session.recordDecision({...result});return result;});
 app.post('/api/simulations/:id/proposals',async(req,reply)=>{const e=get(req,reply);if(!e)return;const b=req.body as any;if(!b||typeof b.message!=='string'||typeof b.expectedVersion!=='string'||Object.keys(b).some(k=>!['message','expectedVersion'].includes(k)))return fail(reply,'INVALID_INPUT','message and expectedVersion required');if(state(e).policy.version!==b.expectedVersion)return fail(reply,'POLICY_VERSION_CHANGED','Refresh policy before proposing',409);return e.session.proposePolicy(b.message);});
 app.post('/api/simulations/:id/proposals/:proposalId/confirm',async(req,reply)=>{const e=get(req,reply);if(!e)return;const b=req.body as any;if(!b||typeof b.expectedVersion!=='string'||Object.keys(b).some(k=>k!=='expectedVersion'))return fail(reply,'INVALID_INPUT','expectedVersion required');if(state(e).policy.version!==b.expectedVersion)return fail(reply,'POLICY_VERSION_CHANGED','Refresh policy before confirming',409);e.session.confirmPolicy((req.params as any).proposalId);return state(e);});
 app.post('/api/simulations/:id/control',async(req,reply)=>{const e=get(req,reply);if(!e)return;const b=req.body as any;if(!b||Object.keys(b).some(k=>k!=='action')||typeof b.action!=='string')return fail(reply,'INVALID_INPUT','action required');switch(b.action){case'RUN':if(['PAUSED','CLOSED'].includes(state(e).status))return fail(reply,'SESSION_NOT_ACTIVE','Create a new synthetic session rather than silently resuming');if(!e.running){await e.session.tick();e.running=true;}break;case'TICK':await e.session.tick();break;case'PAUSE':e.running=false;e.session.pause();break;case'REDUCE_ONLY':e.session.enterReduceOnly();break;case'WITHDRAW':e.running=false;e.session.withdraw();break;default:return fail(reply,'UNSUPPORTED_ACTION','Only isolated synthetic operations are available');}return state(e);});
 app.get('/api/simulations/:id/evidence',async(req,reply)=>{const e=get(req,reply);if(!e)return;reply.header('Content-Disposition','attachment; filename="basis-synthetic-evidence.json"');return sealEvidence({schemaVersion:'hsk-local-evidence/1',dataMode:'SIMULATION',realTransactionHashes:[],buildSha:options.buildSha??null,exportedAt:new Date().toISOString(),state:state(e)});});
 // No general RPC relay, signer endpoint or live broadcasting route exists in this server.
 const timer=setInterval(()=>{for(const[id,e]of sessions){if(Date.now()-e.createdAt>3600000){sessions.delete(id);continue;}if(e.running){void e.session.tick().catch(()=>{e.running=false;});}}},options.intervalMs??10000);timer.unref();app.addHook('onClose',async()=>clearInterval(timer));
 app.setNotFoundHandler(async(req,reply)=>{if(req.url.startsWith('/api/'))return fail(reply,'NOT_FOUND','Unknown API route',404);if(req.method!=='GET')return fail(reply,'NOT_FOUND','Not found',404);const pathname=new URL(req.url,origin).pathname;const root=path.resolve('dist/web');const asset=pathname.startsWith('/assets/')?path.resolve(root,'.'+pathname):path.join(root,'index.html');if(!asset.startsWith(root+path.sep))return fail(reply,'NOT_FOUND','Not found',404);try{const bytes=await readFile(asset);const ext=path.extname(asset);reply.type(({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'} as Record<string,string>)[ext]??'application/octet-stream');return bytes;}catch{return fail(reply,'UI_NOT_BUILT','Build the web app before opening the demo',503);}});
 return app;
}
