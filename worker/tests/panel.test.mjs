import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, pbkdf2Sync, randomBytes } from "node:crypto";
import { build } from "esbuild";
import Database from "better-sqlite3";
import { renderMarkdown } from "../web/assets/markdown.js";

const bundle=await build({entryPoints:["src/index.ts"],bundle:true,format:"esm",platform:"node",loader:{".yaml":"text"},write:false});
const {default:worker}=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const schema=readFileSync("migrations/0001_schema.sql","utf8");
function fixture(){
  const db=new Database(":memory:");db.pragma("foreign_keys=ON");db.exec(schema);
  const salt=randomBytes(16),password="existing-password",hash="pbkdf2_sha256$100000$"+salt.toString("base64")+"$"+pbkdf2Sync(password,salt,100000,32,"sha256").toString("base64");
  const insert=db.prepare("INSERT INTO users(id,username,password_hash,subscription_username,is_admin,is_active) VALUES (?,?,?,?,?,?)");
  insert.run(1,"old-admin",hash,"admin-sub",1,1);insert.run(2,"old-user",hash,"user-sub",0,1);
  for(const [id,token] of [[1,"admin-session"],[2,"user-session"]])db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").run(createHash("sha256").update(token).digest("hex"),id,"2099-01-01T00:00:00.000Z");
  const set=db.prepare("UPDATE settings SET value=? WHERE key=?");
  set.run("https://example.com/sub/{username}","home_subscription_link_prefix");
  set.run("true","home_show_generate_button");set.run("false","home_show_subscription_link_button");
  set.run("true","shadowrocket_use_base64");set.run("**原有节点说明**","node_display_text");
  db.prepare("INSERT INTO subscription_prefixes(name,url_prefix) VALUES(?,?)").run("old-source","https://example.com/legacy/");
  const calls=[];
  const env={DB:{prepare(sql){calls.push(sql);let args=[];const p=db.prepare(sql);return {bind(...v){args=v;return this},first(){return p.get(...args)??null},all(){return {results:p.all(...args)}},run(){return {success:true,meta:p.run(...args)}}}}},ASSETS:{fetch(){return Promise.resolve(new Response("static"))}}};
  async function req(path,token,method="GET",body){return worker.fetch(new Request("https://panel.example"+path,{method,headers:{...(token?{cookie:"vps_sub_session="+token}:{}),...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})}),env)}
  return {db,env,calls,req,hash,password};
}
test("static and unauthenticated requests do not query D1",async()=>{const f=fixture();assert.equal(await(await f.req("/")).text(),"static");assert.equal((await f.req("/api/home")).status,401);assert.equal(f.calls.length,0);f.db.close()});
test("existing session, identity, and home prefix remain valid with one query",async()=>{const f=fixture();const r=await f.req("/api/home","user-session");assert.equal(r.status,200);assert.equal(r.headers.get("cache-control"),"no-store");const d=await r.json();assert.equal(d.user.subscriptionUsername,"user-sub");assert.equal(d.subscriptionLinkPrefix,"https://example.com/sub/{username}");assert.equal(f.calls.length,1);assert.equal("content" in d,false);f.db.close()});
test("existing password works; ordinary user cannot access administration",async()=>{const f=fixture();const r=await f.req("/api/login",null,"POST",{username:"old-user",password:f.password});assert.equal(r.status,200);assert.match(r.headers.get("set-cookie"),/HttpOnly/);assert.equal((await r.json()).subscriptionLinkPrefix,"https://example.com/sub/{username}");assert.equal((await f.req("/api/admin/users","user-session")).status,403);assert.equal(f.db.prepare("SELECT password_hash FROM users WHERE id=2").get().password_hash,f.hash);f.db.close()});
test("display update is atomic and retains unrelated legacy settings and user data",async()=>{const f=fixture();let r=await f.req("/api/admin/content","admin-session");assert.equal(f.calls.length,2);const old=await r.json();const ipv6=f.db.prepare("SELECT value FROM settings WHERE key='ipv6_mapping'").get().value;f.calls.length=0;r=await f.req("/api/admin/content","admin-session","PUT",{textTitle:old.textTitle,tableTitle:old.tableTitle,text:"新说明",table:old.table,subscriptionLinkPrefix:"https://example.org/sub/"});assert.equal(r.status,200);assert.equal(f.calls.length,3);const d=await r.json();assert.equal("shadowrocketUseBase64" in d,false);assert.equal("showGenerateButton" in d,false);assert.equal("showSubscriptionLinkButton" in d,false);assert.equal(f.db.prepare("SELECT count(*) n FROM users").get().n,2);assert.equal(f.db.prepare("SELECT count(*) n FROM subscription_prefixes").get().n,1);assert.equal(f.db.prepare("SELECT value FROM settings WHERE key='ipv6_mapping'").get().value,ipv6);assert.equal(f.db.prepare("SELECT password_hash FROM users WHERE id=2").get().password_hash,f.hash);assert.equal((await(await f.req("/api/nodes","user-session")).json()).text,"新说明");f.db.close()});
test("no-op user update never exposes password hash",async()=>{const f=fixture();const r=await f.req("/api/admin/users/2","admin-session","PATCH",{});assert.equal(r.status,200);assert.equal("password_hash" in (await r.json()).user,false);f.db.close()});
test("new UI omits old navigation and switches",()=>{const js=readFileSync("web/assets/panel.js","utf8");for(const forbidden of ["显示生成订阅按钮","显示订阅链接按钮","IPv6 映射","/api/generate","/api/admin/prefixes"])assert.equal(js.includes(forbidden),false,"unexpected obsolete feature: "+forbidden);assert.match(js,/订阅链接/);assert.match(js,/home/);assert.ok(!renderMarkdown("<script>alert(1)</script>").includes("<script>"))});

test("removed endpoints return 404 without database calls",async()=>{const f=fixture();for(const [path,method] of [["/subscription.yaml","GET"],["/api/generate","POST"],["/api/me","GET"],["/api/admin/ipv6-mappings","GET"],["/api/admin/prefixes","GET"]])assert.equal((await f.req(path,"admin-session",method)).status,404,path);assert.equal(f.calls.length,0);f.db.close()});
test("optional cleanup preserves all active account and display data",()=>{const f=fixture();const snapshot=()=>[f.db.prepare("SELECT * FROM users ORDER BY id").all(),f.db.prepare("SELECT * FROM sessions ORDER BY token_hash").all(),f.db.prepare("SELECT * FROM settings WHERE key LIKE 'node_display_%' OR key='home_subscription_link_prefix' ORDER BY key").all()];const before=snapshot();f.db.exec(readFileSync("migrations/0002_remove_legacy.sql","utf8"));assert.deepEqual(snapshot(),before);assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE name='subscription_prefixes'").get(),undefined);f.db.close()});
test("fresh VPS schema contains no retired tables or settings",()=>{const db=new Database(":memory:");db.exec(readFileSync("src/schema.sql","utf8"));assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='subscription_prefixes'").get(),undefined);assert.deepEqual(db.prepare("SELECT key FROM settings ORDER BY key").all().map(r=>r.key),["home_subscription_link_prefix","node_display_table","node_display_table_title","node_display_text","node_display_text_title"]);db.close()});

test("incomplete display update is rejected rather than overwriting existing data",async()=>{const f=fixture();const r=await f.req("/api/admin/content","admin-session","PUT",{table:{columns:[],rows:[]}});assert.equal(r.status,400);assert.equal((await(await f.req("/api/nodes","user-session")).json()).text,"**原有节点说明**");f.db.close()});

test("node name placement round-trips with reordered cells and defaults safely for old or invalid tables",async()=>{
  const f=fixture();
  try{
    const old=await(await f.req("/api/admin/content","admin-session")).json();
    assert.equal(old.table.nameColumnIndex,undefined);
    const table={columns:["同名","同名"],rows:[{name:"B",cells:["2","1"]},{name:"A",cells:["4","3"]}]};
    for(const index of [2,1,0,-1,3,1.5,"1"]){
      const r=await f.req("/api/admin/content","admin-session","PUT",{...old,table:{...table,nameColumnIndex:index}});
      assert.equal(r.status,200);
      const expected=index===1||index===2?{...table,nameColumnIndex:index}:table;
      assert.deepEqual((await r.json()).table,expected);
      assert.deepEqual((await(await f.req("/api/nodes","user-session")).json()).table,expected);
    }
  }finally{f.db.close()}
});
