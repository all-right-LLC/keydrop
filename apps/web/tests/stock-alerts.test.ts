import {it,expect,vi} from "vitest";
import {testDatabase} from "./d1";
import {createProduct,createBatch,changeCodeStatus,updateProduct} from "../src/lib/server/inventory";
import {createCampaign,setCampaignStatus} from "../src/lib/server/campaigns";
import {claimCode,type ClaimServices} from "../src/lib/server/claims";
import {reserveOrder,attachCheckout,settleOrder,fulfillWaitingOrder} from "../src/lib/server/orders";
import {restockBatch} from "../src/lib/server/restock";
import {deliverWebhookOutbox,type WebhookEnvelope} from "../src/lib/server/webhook-outbox";
import {heartbeatUrl,sendHeartbeat} from "../src/lib/server/heartbeat";
const secret="ab".repeat(32);
type Row={type:string;data_json:string};
const events=(sqlite:ReturnType<typeof testDatabase>["sqlite"],type:string)=>(sqlite.prepare("SELECT type,data_json FROM webhook_events WHERE type=? ORDER BY created_at,rowid").all(type) as Row[]).map(r=>JSON.parse(r.data_json));

it("低庫存：降到門檻和歸零各發一次，沒設門檻不發，24 小時內同數量不重發",async()=>{
 const {db,sqlite}=testDatabase();try{
  const p=await createProduct(db,{name:"App",slug:"app",lowStockThreshold:2});
  const off=await createProduct(db,{name:"Off",slug:"off"});
  await createBatch(db,secret,{productId:p.id,name:"B",kind:"external",source:"manual",codes:["a","b","c","d"]});
  await createBatch(db,secret,{productId:off.id,name:"B",kind:"external",source:"manual",codes:["x"]});
  const ids=(sqlite.prepare("SELECT id FROM codes WHERE product_id=? ORDER BY id").all(p.id) as {id:string}[]).map(r=>r.id);
  await changeCodeStatus(db,{productId:p.id,ids:[ids[0]],action:"revoke"});
  expect(events(sqlite,"inventory.low")).toEqual([]);
  await changeCodeStatus(db,{productId:p.id,ids:[ids[1]],action:"revoke"});
  expect(events(sqlite,"inventory.low")).toEqual([{available:2,threshold:2}]);
  // 放回又拿走：同一數量 24 小時內不重發。
  await changeCodeStatus(db,{productId:p.id,ids:[ids[1]],action:"restore"});
  await changeCodeStatus(db,{productId:p.id,ids:[ids[1]],action:"revoke"});
  expect(events(sqlite,"inventory.low")).toHaveLength(1);
  await changeCodeStatus(db,{productId:p.id,ids:[ids[2],ids[3]],action:"revoke"});
  expect(events(sqlite,"inventory.low")).toEqual([{available:2,threshold:2},{available:0,threshold:2}]);
  const offCode=(sqlite.prepare("SELECT id FROM codes WHERE product_id=?").get(off.id) as {id:string}).id;
  await changeCodeStatus(db,{productId:off.id,ids:[offCode],action:"revoke"});
  expect(sqlite.prepare("SELECT count(*) n FROM webhook_events WHERE type='inventory.low' AND product_id=?").get(off.id)?.n).toBe(0);
 }finally{sqlite.close();}
});

it("更新商品時省略門檻會保留原值，明確給 null 才關閉",async()=>{
 const {db,sqlite}=testDatabase();try{
  const p=await createProduct(db,{name:"App",slug:"app",lowStockThreshold:5});
  await updateProduct(db,p.id,{name:"App 2",slug:"app"});
  expect(sqlite.prepare("SELECT low_stock_threshold t FROM products").get()?.t).toBe(5);
  await updateProduct(db,p.id,{name:"App 2",slug:"app",lowStockThreshold:null});
  expect(sqlite.prepare("SELECT low_stock_threshold t FROM products").get()?.t).toBe(null);
  await expect(updateProduct(db,p.id,{name:"App 2",slug:"app",lowStockThreshold:-1})).rejects.toThrow();
 }finally{sqlite.close();}
});

it("已付款缺貨時發 order.awaiting_stock 一次，交付事件帶金額",async()=>{
 const {db,sqlite}=testDatabase();try{
  const product=await createProduct(db,{name:"App",slug:"app",priceMinor:500,shortagePolicy:"backorder"});
  const batch=await createBatch(db,secret,{productId:product.id,name:"Sales",kind:"external",source:"import",codes:["original"]});
  const order=await reserveOrder(db,{productId:product.id,batchId:batch.id,buyerKey:"buyer",idempotencyKey:crypto.randomUUID()});
  await attachCheckout(db,order.id,"cs_test");
  await changeCodeStatus(db,{productId:product.id,ids:[order.reserved_code_id],action:"revoke"});
  expect((await settleOrder(db,{orderId:order.id,sessionId:"cs_test",paymentIntentId:"pi_test",amountMinor:500,currency:"USD"})).status).toBe("backorder");
  expect(events(sqlite,"order.awaiting_stock")).toEqual([{orderId:order.id,status:"backorder",amountMinor:500,listAmountMinor:500,currency:"USD"}]);
  await restockBatch(db,secret,{productId:product.id,batchId:batch.id,idempotencyKey:crypto.randomUUID(),codes:["new"]});
  expect((await fulfillWaitingOrder(db,order.id))?.status).toBe("fulfilled");
  expect(events(sqlite,"order.awaiting_stock")).toHaveLength(1);
  expect(events(sqlite,"order.delivered")[0]).toMatchObject({orderId:order.id,amountMinor:500,listAmountMinor:500,currency:"USD"});
 }finally{sqlite.close();}
});

it("投遞時附上商品名稱；領取事件附上活動名稱；不含原始碼",async()=>{
 const {db,sqlite}=testDatabase();try{
  const services:ClaimServices={encryptionSecret:secret,identitySecret:"test-identity-secret-32-characters-long",purchasedCount:async()=>0,qualify:async()=>({allowed:false}),now:()=>1000};
  const p=await createProduct(db,{name:"My App",slug:"app"});
  const b=await createBatch(db,secret,{productId:p.id,name:"Launch",kind:"external",source:"manual",codes:["secret-code"]});
  const c=await createCampaign(db,{productId:p.id,batchId:b.id,name:"Launch week",slug:"launch",conditions:{type:"always"}});
  await setCampaignStatus(db,c.id,1,"active");
  sqlite.prepare("INSERT INTO webhook_endpoints(id,name,url,secret_name,events_json,products_json,created_at) VALUES(?,?,?,?,?,?,?)").run("endpoint","Push","https://example.com/events","TEST_SECRET",JSON.stringify(["code.claimed"]),null,0);
  await claimCode(db,{campaignId:c.id,idempotencyKey:crypto.randomUUID()},{userId:"u",emailVerified:false},services);
  const sent:WebhookEnvelope[]=[];
  expect(await deliverWebhookOutbox(db,async(_t,e)=>{sent.push(e);return 200;},Date.now()+1000)).toEqual({delivered:1,failed:0});
  expect(sent[0]).toMatchObject({type:"code.claimed",productName:"My App",data:{campaignId:c.id,campaignName:"Launch week"}});
  expect(JSON.stringify(sent)).not.toContain("secret-code");
 }finally{sqlite.close();}
});

it("心跳：沒設不送、只接受 https、失敗不拋錯、不跟隨轉址",async()=>{
 expect(heartbeatUrl(undefined)).toBe(null);
 expect(heartbeatUrl("  ")).toBe(null);
 expect(()=>heartbeatUrl("http://example.com/ping")).toThrow("HEARTBEAT_URL_INVALID");
 expect(()=>heartbeatUrl("https://user:pass@example.com/ping")).toThrow("HEARTBEAT_URL_INVALID");
 const ok=vi.fn(async()=>new Response(null,{status:200}));
 expect(await sendHeartbeat(undefined,ok as unknown as typeof fetch)).toBe(false);
 expect(ok).not.toHaveBeenCalled();
 expect(await sendHeartbeat("https://example.com/ping/abc",ok as unknown as typeof fetch)).toBe(true);
 expect((ok.mock.calls[0] as unknown[])[1]).toMatchObject({method:"GET",redirect:"manual"});
 expect(await sendHeartbeat("https://example.com/ping",(async()=>{throw new Error("down");}) as unknown as typeof fetch)).toBe(false);
 expect(await sendHeartbeat("https://example.com/ping",(async()=>new Response(null,{status:302})) as unknown as typeof fetch)).toBe(false);
});
