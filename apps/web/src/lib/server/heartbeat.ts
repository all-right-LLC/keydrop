// 排程心跳：每次排程全部成功後打一下外部監控的網址（Opush、Healthchecks.io 等都可以）。
// 排程停擺或有工作失敗就不會打，交給監控服務在逾時後告警。網址通常含權杖，不記錄、不回傳。
export function heartbeatUrl(raw:string|undefined):URL|null{
 if(!raw?.trim())return null;
 let url:URL;
 try{url=new URL(raw.trim());}catch{throw new Error("HEARTBEAT_URL_INVALID");}
 if(url.protocol!=="https:"||url.username||url.password)throw new Error("HEARTBEAT_URL_INVALID");
 return url;
}
export async function sendHeartbeat(raw:string|undefined,fetcher:typeof fetch=fetch,timeoutMs=5000){
 const url=heartbeatUrl(raw);if(!url)return false;
 const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeoutMs);
 try{
  // 原生 Workers fetch 需要全域 this。
  const response=await fetcher.call(globalThis,url,{method:"GET",redirect:"manual",cache:"no-store",signal:controller.signal});
  await response.body?.cancel();
  return response.status>=200&&response.status<300;
 }catch{return false;}finally{clearTimeout(timer);}
}
