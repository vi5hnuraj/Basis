import {createApp} from './app.js';
import {createDecisionEngine} from './ai-decision.js';
import {resolveOrigin} from './origin.js';
import {createLiveSource,defaultLiveDir,defaultObserver} from './live-source.js';
import {createOllamaChatModel} from './chat.js';
import {createStructuredModelAdapter} from '../../packages/strategy/src/model-adapter.js';
import type {ModelAdapter} from '../../packages/strategy/src/index.js';
const provider='sub2api',model=process.env.HSK_AI_MODEL??'gpt-6-luna';
let adapter:ModelAdapter|null=null;
try{if(process.env.S2A_BASE_URL&&process.env.S2A_API_KEY)adapter=createStructuredModelAdapter({endpoint:new URL('/v1/chat/completions',process.env.S2A_BASE_URL).toString(),allowedOrigin:new URL(process.env.S2A_BASE_URL).origin,apiKey:process.env.S2A_API_KEY,provider,model});}catch{adapter=null;}finally{delete process.env.S2A_API_KEY;}
const decision=createDecisionEngine({adapter,provider,model:adapter?model:null,timeoutMs:Number(process.env.HSK_AI_TIMEOUT_MS??15000)});
const port=Number(process.env.PORT??3100);
if(!Number.isInteger(port)||port<1||port>65535)throw Error('INVALID_PORT');
const liveDir=defaultLiveDir();
const live=createLiveSource({dir:liveDir,observer:process.env.BASIS_OBSERVER==='0'?null:defaultObserver()});
const host=process.env.HOST??'127.0.0.1';
// Chat on a local Ollama model. Its confirm route only tightens the owner's overlay; it is on by default only when the server listens on loopback.
const chatModelName=process.env.BASIS_CHAT_MODEL??'llama3.2';
const chatModel=process.env.BASIS_CHAT==='0'?null:createOllamaChatModel({endpoint:process.env.BASIS_CHAT_ENDPOINT??'http://127.0.0.1:11434/v1/chat/completions',model:chatModelName,timeoutMs:Number(process.env.BASIS_CHAT_TIMEOUT_MS??40000)});
const loopback=['127.0.0.1','localhost','::1'].includes(host);
const allowWrites=process.env.BASIS_LIVE_WRITES!==undefined?process.env.BASIS_LIVE_WRITES==='1':loopback;
const app=createApp({origin:resolveOrigin(process.env,port),buildSha:process.env.BUILD_SHA,decision,live,chat:{model:chatModel,allowWrites,turnTimeoutMs:Number(process.env.BASIS_CHAT_TURN_MS??45000)}});
await app.listen({host,port});
console.log(`BASIS server: live view of ${liveDir} (read-only; the server never signs or broadcasts); chat model ${chatModel?chatModelName:'off'} (writes ${allowWrites?'on':'off'}); sandbox is synthetic; advisory model ${adapter?model:'NOT_CONFIGURED'}`);
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>void app.close().then(()=>process.exit(0)));
