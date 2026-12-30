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
async function openEditor(page){
  let saved;
  await page.route("https://panel.test/**",async route=>{
    const path=new URL(route.request().url()).pathname;
    if(assets[path]){const [file,type]=assets[path];return route.fulfill({body:readFileSync(file),contentType:type})}
    let data;
    if(path==="/api/home")data={user,subscriptionLinkPrefix:source.subscriptionLinkPrefix};
    else if(path==="/api/admin/content"){if(route.request().method()==="PUT"){saved=route.request().postDataJSON();data=saved}else data=saved||source}
    else if(path==="/api/nodes")data=saved||source;
    else return route.fulfill({status:404,body:"{}"});
    return route.fulfill({json:data});
  });
  await page.goto("https://panel.test/");
  await page.getByRole("button",{name:"展示内容"}).click();
  await page.locator(".editable").waitFor();
  return ()=>saved;
}
test("responsive editor and readonly table stay inside cards; long text survives save",async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    for(const width of [1920,1280,768,390]){
      const page=await browser.newPage({viewport:{width,height:900},colorScheme:"dark"});
      const saved=await openEditor(page);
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
      assert.equal(saved().table.rows[0].cells[4],text);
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

test("move full rows and columns, including the node name, then save and reload",async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage({viewport:{width:1440,height:960}});
    const saved=await openEditor(page);
    const row=i=>page.locator('[data-move="row"][data-index="'+i+'"]');
    const col=i=>page.locator('[data-move="col"][data-index="'+i+'"]');
    await page.locator('[data-cell="0,0"]').fill("多行\n地区");
    await page.locator('[data-col="0"]').fill("地区");
    await row(1).evaluate(el=>el.scrollIntoView({block:"center"}));
    await row(0).dragTo(row(2));
    assert.equal(await page.locator('[data-name="2"]').inputValue(),"US-node-0");
    await col(1).dragTo(col(3));
    assert.equal(await page.locator('[data-cell="2,2"]').inputValue(),"多行\n地区");
    await col(0).press("ArrowRight");
    assert.equal(await page.locator("#dirty").textContent(),"有未保存的更改");
    await page.locator("#save-content").click();
    await page.getByText("展示内容已保存",{exact:true}).waitFor();
    const table=saved().table;
    assert.equal(table.nameColumnIndex,1);
    assert.deepEqual(table.columns,["带宽（Mbps）","线路","地区",...source.table.columns.slice(3)]);
    assert.deepEqual(table.rows.slice(0,3).map(r=>r.name),["US-node-1","US-node-2","US-node-0"]);
    assert.deepEqual(table.rows[2].cells,["1000","优化中转","多行\n地区",...source.table.rows[0].cells.slice(3)]);
    await page.reload();
    await page.getByRole("button",{name:"节点展示"}).click();
    await page.locator("tbody").waitFor();
    assert.deepEqual((await page.locator("thead th").allTextContents()).slice(0,4),["带宽（Mbps）","节点","线路","地区"]);
    assert.deepEqual((await page.locator("tbody tr").nth(2).locator("td").allTextContents()).slice(0,4),["1000","US-node-0","优化中转","多行\n地区"]);
  }finally{await browser.close()}
});

test("touch positioning, deletion before name and discarding edits",async()=>{
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage({viewport:{width:390,height:844},hasTouch:true});
    const saved=await openEditor(page);
    async function move(axis,position){
      await page.locator('[data-move="'+axis+'"]').first().tap();
      await page.locator("dialog input").fill(String(position));
      await page.locator("dialog .primary").tap();
      await page.locator("dialog").waitFor({state:"detached"});
    }
    await move("row",18);
    assert.equal(await page.locator('[data-name="17"]').inputValue(),"US-node-0");
    assert.equal(await page.locator("#dirty").textContent(),"有未保存的更改");
    page.on("dialog",dialog=>dialog.accept());
    await page.locator("#discard").tap();
    assert.equal(await page.locator('[data-name="0"]').inputValue(),"US-node-0");
    assert.equal(await page.locator("#dirty").textContent(),"");
    await move("col",8);
    await page.locator('[data-delete-col="0"]').tap();
    await page.locator("#add-col").tap();
    await page.locator("#save-content").tap();
    await page.getByText("展示内容已保存",{exact:true}).waitFor();
    assert.equal(saved().table.nameColumnIndex,6);
    assert.deepEqual(saved().table.rows[0].cells,[...source.table.rows[0].cells.slice(1),""]);
  }finally{await browser.close()}
});
