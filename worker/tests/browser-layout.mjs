import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";

const user={id:1,username:"admin",subscriptionUsername:"admin-sub",isAdmin:true,isActive:true};
const source={textTitle:"节点说明",tableTitle:"节点表格",text:"# 节点类型\n\n这是原有节点说明。",subscriptionLinkPrefix:"https://example.com/sub/{username}",table:{columns:["国家/地区","带宽（Mbps）","线路","IP 质量","用途","额外备注","服务商"],rows:Array.from({length:18},(_,i)=>({name:"US-node-"+i,cells:["美国","1000","优化中转","⭐⭐⭐⭐⭐","适合需要长文本说明的应用场景，测试换行和表格边界。","https://example.com/"+ "x".repeat(120),"VPS"]}))}};
const assets={
  "/":["web/index.html","text/html"],
  "/assets/panel.js":["web/assets/panel.js","text/javascript"],
  "/assets/panel.css":["web/assets/panel.css","text/css"],
  "/assets/markdown.js":["web/assets/markdown.js","text/javascript"]
};
test("responsive editor and readonly table stay inside cards; long text survives save",async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const width of [1920,1280,768,390]){
      const page=await browser.newPage({viewport:{width,height:900},colorScheme:"dark"});
      let saved;
      await page.route("https://panel.test/**",async route=>{
        const path=new URL(route.request().url()).pathname;
        if(assets[path]){const [file,type]=assets[path];return route.fulfill({body:readFileSync(file),contentType:type})}
        let data;
        if(path==="/api/home")data={user,subscriptionLinkPrefix:source.subscriptionLinkPrefix};
        else if(path==="/api/admin/content"){if(route.request().method()==="PUT"){saved=route.request().postDataJSON();data=saved}else data=source}
        else if(path==="/api/nodes")data=saved||source;
        else return route.fulfill({status:404,body:"{}"});
        return route.fulfill({json:data});
      });
      await page.goto("https://panel.test/");
      await page.getByRole("button",{name:"展示内容"}).click();
      await page.locator(".editable").waitFor();
      async function check(){
        const sizes=await page.evaluate(()=>{
          const wrap=document.querySelector("#view .table-wrap");
          const card=wrap.closest(".card");
          const content=document.querySelector(".content");
          const main=document.querySelector(".main");
          const r=wrap.getBoundingClientRect(),c=card.getBoundingClientRect();
          return {doc:document.documentElement.scrollWidth,vw:innerWidth,wrapRight:r.right,wrapLeft:r.left,cardRight:c.right,cardLeft:c.left,scroll:wrap.scrollWidth,client:wrap.clientWidth,content:content.clientWidth,main:main.clientWidth};
        });
        assert.ok(sizes.doc<=width+1,JSON.stringify(sizes));
        assert.ok(sizes.wrapRight<=sizes.cardRight+1&&sizes.wrapLeft>=sizes.cardLeft-1,JSON.stringify(sizes));
        assert.ok(Math.abs(sizes.main-sizes.content)<=2,JSON.stringify(sizes));
        return sizes;
      }
      const sizes=await check();
      if(width===390||width===768)assert.ok(sizes.scroll>sizes.client,"narrow table must scroll internally");
      const button=page.locator("[data-delete-row]").first();
      assert.ok(await button.evaluate(b=>b.scrollWidth<=b.clientWidth+2),"delete button must not wrap or clip");
      const text="测试多行内容\n第二行保留";
      await page.locator('[data-cell="0,4"]').fill(text);
      await page.locator("#save-content").click();
      await page.getByText("展示内容已保存",{exact:true}).waitFor();
      assert.equal(saved.table.rows[0].cells[4],text);
      await page.getByRole("button",{name:"节点展示"}).click();
      await page.locator(".table-wrap").waitFor();
      await check();
      await page.close();
    }
  }finally{await browser.close()}
});
test("login card stays compact on wide desktop",async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage({viewport:{width:1920,height:900}});
    await page.route("https://panel.test/**",async route=>{const path=new URL(route.request().url()).pathname;if(assets[path]){const [file,type]=assets[path];return route.fulfill({body:readFileSync(file),contentType:type})}return route.fulfill({status:401,json:{error:"请先登录"}})});
    await page.goto("https://panel.test/");await page.locator(".login").waitFor();assert.ok((await page.locator(".login").boundingBox()).width<=411);
  }finally{await browser.close()}
});
