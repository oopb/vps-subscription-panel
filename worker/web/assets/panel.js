import { esc, safeImageUrl, renderMarkdown } from "./markdown.js";
const root = document.getElementById("app");
const icons = {
  grip:'<path stroke-width="3" d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01"/>',
  brand:'<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"/>',
  link:'<path d="M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2"/>',
  nodes:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  users:'<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6M18 14a5 5 0 0 1 3 4v2"/>',
  settings:'<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="var(--surface)"/><circle cx="15" cy="12" r="2" fill="var(--surface)"/><circle cx="11" cy="18" r="2" fill="var(--surface)"/>',
  exit:'<path d="M10 17l5-5-5-5M15 12H3M13 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-6"/>',
  arrow:'<path d="M7 17 17 7M7 7h10v10"/>'
};
const icon = name => '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+icons[name]+'</svg>';
const tabs = [{id:"home",label:"我的订阅",icon:"link"},{id:"nodes",label:"节点展示",icon:"nodes"},{id:"users",label:"用户管理",icon:"users",admin:true},{id:"content",label:"展示内容",icon:"settings",admin:true}];
let state = initial(), epoch=0, navigation=0;
let pending = new Map();
function initial(){return {user:null,prefix:"",page:"home",nodes:null,users:null,content:null,draft:null,dirty:false,search:""}}
class ApiError extends Error {constructor(status,message){super(message);this.status=status}}
async function api(path, method="GET", body){
  const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),15000);
  try{
    const res=await fetch(path,{method,credentials:"same-origin",cache:"no-store",signal:controller.signal,...(body===undefined?{}:{headers:{"content-type":"application/json"},body:JSON.stringify(body)})});
    let data;try{data=await res.json()}catch{throw new ApiError(res.status,"服务器返回了无法识别的响应")}
    if(!res.ok)throw new ApiError(res.status,data.error||"请求失败");
    return data;
  }catch(err){if(err.name==="AbortError")throw new Error("请求超时，请重试");throw err}finally{clearTimeout(timer)}
}
function reset(){epoch++;navigation++;state=initial();pending.clear()}
function notice(text="",error=false){const el=document.getElementById("notice");if(!el)return;el.textContent=text;el.className="notice"+(error?" error":"");el.hidden=!text}
function handleError(err,expected=epoch){if(expected!==epoch)return;if(err.status===401){reset();showLogin("登录已失效，请重新登录");return}notice(err.message||"请求失败",true)}
function safeSubscription(prefix,user){
  if(!prefix||!user)return "";
  prefix=prefix.trim();
  const name=encodeURIComponent(user.subscriptionUsername||user.username);
  try{const url=new URL(prefix.includes("{username}")?prefix.replaceAll("{username}",name):prefix+name);return ["https:","http:"].includes(url.protocol)&&!url.username&&!url.password?url.href:""}catch{return ""}
}
function showLogin(message=""){
  root.innerHTML='<main class="center"><section class="card login"><div class="brand"><span class="mark">'+icon("brand")+'</span> VPS Panel</div><div class="heading" style="margin-top:24px"><h1>欢迎回来</h1><p class="muted">登录以获取你的专属订阅。</p></div><form id="login"><label>用户名<input name="username" autocomplete="username" required></label><label>密码<input name="password" type="password" autocomplete="current-password" required></label><button class="primary" type="submit">登录</button><div id="login-error" role="alert" class="notice error" hidden></div></form></section></main>';
  const err=document.getElementById("login-error");err.textContent=message;err.hidden=!message;
  document.getElementById("login").addEventListener("submit",async e=>{
    e.preventDefault();const form=e.currentTarget,button=form.querySelector("button");if(button.disabled)return;button.disabled=true;button.textContent="登录中…";err.hidden=true;
    try{const fields=new FormData(form);const data=await api("/api/login","POST",{username:fields.get("username"),password:fields.get("password")});reset();state.user=data.user;state.prefix=data.subscriptionLinkPrefix||"";mount()}
    catch(error){err.textContent=error.message;err.hidden=false;button.disabled=false;button.textContent="登录"}
  });
}
function mount(){
  root.innerHTML='<div class="shell"><aside class="sidebar"><div class="brand"><span class="mark">'+icon("brand")+'</span> VPS Panel</div><div class="nav-label">工作台</div><nav class="nav" aria-label="导航">'+tabs.filter(t=>!t.admin||state.user.isAdmin).map(t=>'<button type="button" data-page="'+t.id+'">'+icon(t.icon)+esc(t.label)+'</button>').join("")+'</nav><div class="sidebar-footer muted">订阅管理控制台</div></aside><div class="main"><header class="topbar"><span id="crumb" class="muted">工作台</span><div class="userbar"><span class="avatar">'+esc(state.user.username.slice(0,1).toUpperCase())+'</span><span>'+esc(state.user.username)+'</span><button id="logout" title="退出登录">'+icon("exit")+'退出</button></div></header><main class="content"><div id="notice" role="status" class="notice" hidden></div><div id="view" class="stack"></div></main></div></div>';
  root.querySelectorAll("[data-page]").forEach(b=>b.addEventListener("click",()=>openPage(b.dataset.page)));
  document.getElementById("logout").addEventListener("click",async e=>{
    if(savingEpoch===epoch){notice("正在保存，请稍候");return}
    if(state.dirty&&!confirm("有未保存的展示内容，确定退出？"))return;
    const button=e.currentTarget;button.disabled=true;
    try{await api("/api/logout","POST",{});reset();showLogin()}
    catch(error){handleError(error);button.disabled=false}
  });
  showPage();
}
function heading(title,description){return '<div class="heading"><h1>'+esc(title)+'</h1><p class="muted">'+esc(description)+'</p></div>'}
function updateNav(){const t=tabs.find(t=>t.id===state.page);document.getElementById("crumb").textContent=t.label;root.querySelectorAll("[data-page]").forEach(b=>b.dataset.page===state.page?b.setAttribute("aria-current","page"):b.removeAttribute("aria-current"))}
async function refreshHome(){
  const generation=epoch;
  try{const data=await api("/api/home");if(generation!==epoch)return;const changed=state.user.isAdmin!==data.user.isAdmin;state.user=data.user;state.prefix=data.subscriptionLinkPrefix||"";if(changed){if(!state.user.isAdmin){state.users=null;state.content=null;state.draft=null;state.dirty=false;state.page="home"}mount()}else if(state.page==="home")showPage()}
  catch(error){handleError(error,generation)}
}
const paths={nodes:"/api/nodes",users:"/api/admin/users",content:"/api/admin/content"};
async function openPage(page){
  if(savingEpoch===epoch){notice("正在保存，请稍候");return}
  if(!tabs.some(t=>t.id===page&&(!t.admin||state.user.isAdmin)))return;
  state.page=page;const nav=++navigation, generation=epoch;notice();showPage();window.scrollTo({top:0,behavior:"auto"});
  if(!paths[page]||state[page]!==null)return;
  try{
    if(!pending.has(page)){const p=api(paths[page]);pending.set(page,p);p.finally(()=>{if(pending.get(page)===p)pending.delete(page)}).catch(()=>{})}
    const data=await pending.get(page);if(generation!==epoch)return;
    state[page]=page==="users"?data.users:data;
    if(page==="content"&&!state.dirty){state.draft=structuredClone(data);state.dirty=false}
    if(nav===navigation&&state.page===page)showPage();
  }catch(error){if(generation===epoch&&nav===navigation){handleError(error,generation);if(state.user&&state.page===page){document.getElementById("view").innerHTML=heading(tabs.find(t=>t.id===page).label,"暂时无法加载数据")+'<div class="card"><button id="retry">重试</button></div>';document.getElementById("retry").onclick=()=>openPage(page)}}}
}
function showPage(){
  updateNav();const view=document.getElementById("view");
  if(state.page==="home"){const link=safeSubscription(state.prefix,state.user);view.innerHTML=heading("我的订阅","使用专属订阅链接获取客户端配置。")+'<section class="card subscription"><div class="actions"><span class="mark">'+icon("link")+'</span><div><h2>订阅链接</h2><p class="muted">适用于管理员配置的订阅服务</p></div></div><div class="status '+(!link?"inactive":"")+'"><span class="dot"></span>'+ (link?"订阅入口已配置":"尚未配置有效订阅入口")+'</div>'+(link?'<a class="button primary" href="'+esc(link)+'" referrerpolicy="no-referrer">'+icon("arrow")+'订阅链接</a>':'<button class="primary" disabled>订阅链接</button>')+'<small>订阅链接包含你的专属身份信息，请勿公开分享。</small></section>';return}
  if(state[state.page]===null){view.innerHTML=heading(tabs.find(t=>t.id===state.page).label,"正在加载…")+'<div class="card loading" role="status">正在读取数据…</div>';return}
  if(state.page==="nodes"){const data=state.nodes;view.innerHTML=heading("节点展示","节点说明及服务信息。")+'<section class="card stack"><h2>'+esc(data.textTitle||"节点说明")+'</h2><div class="markdown">'+renderMarkdown(data.text||"")+'</div></section><section class="card stack"><h2>'+esc(data.tableTitle||"节点列表")+'</h2>'+readonlyTable(data.table)+'</section>';return}
  if(state.page==="users"){renderUsers(view);return}
  renderContent(view);
}
// null represents the node name, which is stored separately from row.cells.
function columnOrder(table){
  const order=table.columns.map((_,i)=>i);
  order.splice(table.nameColumnIndex??0,0,null);
  return order;
}
function readonlyTable(table){
  if(!table?.rows?.length)return '<div class="empty">暂无节点信息</div>';
  const order=columnOrder(table);
  const headers=order.map(c=>'<th>'+esc(c===null?"节点":table.columns[c])+'</th>').join("");
  const rows=table.rows.map(row=>'<tr>'+order.map(c=>'<td>'+esc(c===null?row.name:row.cells[c])+'</td>').join("")+'</tr>').join("");
  return '<div class="table-wrap" tabindex="0" aria-label="节点信息表"><table><thead><tr>'+headers+'</tr></thead><tbody>'+rows+'</tbody></table></div>'
}
function renderUsers(view){
  view.innerHTML=heading("用户管理","管理登录账号、订阅用户名及访问权限。")+'<section class="card"><div class="card-head"><h2>用户列表 <small>（'+state.users.length+'）</small></h2><div class="actions"><input class="search" id="search" placeholder="搜索用户名" aria-label="搜索用户名" value="'+esc(state.search)+'"><button id="new-user" class="primary">＋ 新建用户</button></div></div><div id="users-table"></div></section><dialog id="user-dialog"></dialog>';
  const search=document.getElementById("search");search.addEventListener("input",()=>{state.search=search.value;userRows()});
  document.getElementById("new-user").onclick=()=>editUser();userRows();
}
function userRows(){
  const filtered=state.users.filter(u=>(u.username+" "+(u.subscription_username||"")).toLowerCase().includes(state.search.toLowerCase()));
  const el=document.getElementById("users-table");
  el.innerHTML='<div class="table-wrap"><table><thead><tr><th>用户名</th><th>订阅用户名</th><th>角色</th><th>状态</th><th>操作</th></tr></thead><tbody>'+filtered.map(u=>'<tr><td><strong>'+esc(u.username)+'</strong></td><td>'+esc(u.subscription_username||u.username)+'</td><td><span class="pill">'+(u.is_admin?"管理员":"普通用户")+'</span></td><td><span class="pill '+(u.is_active?"active":"")+'">'+(u.is_active?"已启用":"已停用")+'</span></td><td><button data-user="'+u.id+'">编辑</button></td></tr>').join("")+'</tbody></table>'+(!filtered.length?'<div class="empty">没有匹配的用户</div>':'')+'</div>';
  el.querySelectorAll("[data-user]").forEach(b=>b.onclick=()=>editUser(state.users.find(u=>String(u.id)===b.dataset.user)));
}
function editUser(user){
  const d=document.getElementById("user-dialog"), generation=epoch, nav=navigation;
  d.innerHTML='<form id="user-form"><h2>'+(user?"编辑用户":"新建用户")+'</h2><label>用户名<input name="username" required value="'+esc(user?.username||"")+'"></label><label>订阅用户名<input name="subscriptionUsername" value="'+esc(user?.subscription_username||"")+'" placeholder="默认使用用户名"></label><label>'+(user?"新密码（留空不修改）":"密码")+'<input name="password" type="password" autocomplete="new-password" '+(user?"":"required")+' minlength="6"></label><label class="check"><input type="checkbox" name="isAdmin" '+(user?.is_admin?"checked":"")+'> 管理员权限</label><label class="check"><input type="checkbox" name="isActive" '+(!user||user.is_active?"checked":"")+'> 启用账号</label><div class="notice error" id="dialog-error" hidden></div><div class="actions">'+(user&&user.id!==state.user.id?'<button type="button" class="danger" id="delete-user">删除</button>':'')+'<button type="button" id="cancel">取消</button><button type="submit" class="primary">保存</button></div></form>';
  const form=d.querySelector("form"),err=d.querySelector("#dialog-error");let busy=false;
  function setBusy(on){busy=on;form.querySelectorAll("button").forEach(b=>b.disabled=on)}
  d.oncancel=e=>{if(busy)e.preventDefault()};
  d.querySelector("#cancel").onclick=()=>d.close();
  async function mutate(method,body){
    if(busy)return;setBusy(true);err.hidden=true;
    try{
      const data=await api(user?"/api/admin/users/"+user.id:"/api/admin/users",method,body);
      if(generation!==epoch)return;
      if(method==="DELETE")state.users=state.users.filter(u=>u.id!==user.id);
      else if(user)state.users=state.users.map(u=>u.id===user.id?data.user:u);
      else state.users.push(data.user);
      if(d.open)d.close();
      if(nav===navigation&&state.page==="users"){notice(method==="DELETE"?"用户已删除":"用户已保存");showPage()}
      if(user?.id===state.user.id)await refreshHome();
    }catch(error){if(generation!==epoch)return;if(error.status===401)handleError(error,generation);else{err.textContent=error.message;err.hidden=false}}finally{setBusy(false)}
  }
  form.onsubmit=e=>{e.preventDefault();const f=new FormData(form);const payload={username:f.get("username"),subscriptionUsername:f.get("subscriptionUsername"),isAdmin:f.has("isAdmin"),isActive:f.has("isActive")};if(f.get("password"))payload.password=f.get("password");mutate(user?"PATCH":"POST",payload)};
  const del=d.querySelector("#delete-user");if(del)del.onclick=()=>{if(confirm("确认删除该用户？此操作不可撤销。"))mutate("DELETE")};
  d.showModal();
}
function renderContent(view){
  const d=state.draft;
  view.innerHTML=heading("展示内容","配置首页订阅入口、节点说明与展示表格。")+'<section class="card stack"><h2>主页按钮</h2><label>订阅链接前缀<input id="prefix" type="text" inputmode="url" placeholder="https://example.com/sub/" value="'+esc(d.subscriptionLinkPrefix||"")+'"></label><small>支持直接拼接订阅用户名，也支持 {username} 占位符。首页仅提供一个订阅入口。</small></section><section class="card stack"><h2>节点说明</h2><label>展示标题<input id="text-title" value="'+esc(d.textTitle||"")+'"></label><div class="actions"><button id="image-url">插入图片链接</button><button id="image-upload">上传小图片</button><input id="image-file" class="hidden" type="file" accept="image/png,image/jpeg,image/gif,image/webp"></div><div class="editor-grid"><label>Markdown<textarea id="text" rows="10">'+esc(d.text||"")+'</textarea></label><div class="stack"><h3>实时预览</h3><div class="preview markdown" id="preview"></div></div></div><small>建议使用外部图片地址；内嵌图片受 D1 容量限制。</small></section><section class="card stack"><h2>节点表格</h2><label>展示标题<input id="table-title" value="'+esc(d.tableTitle||"")+'"></label><small>拖动行首或表头的六点手柄调整顺序，点击手柄可指定位置。宽表格可左右滚动。</small><div id="editable"></div><div class="actions"><button id="add-row">＋ 添加行</button><button id="add-col">＋ 添加列</button></div></section><div class="actions savebar"><button id="save-content" class="primary">保存展示内容</button><button id="discard">放弃更改</button><span id="dirty" class="muted"></span></div>';
  const bind=(id,key)=>document.getElementById(id).oninput=e=>{d[key]=e.target.value;markDirty()};
  bind("prefix","subscriptionLinkPrefix");bind("text-title","textTitle");bind("table-title","tableTitle");
  const textarea=document.getElementById("text");let timer;
  const preview=()=>{const el=document.getElementById("preview");if(el&&state.draft===d)el.innerHTML=renderMarkdown(d.text||"")};
  textarea.oninput=()=>{d.text=textarea.value;markDirty();clearTimeout(timer);timer=setTimeout(preview,200)};preview();
  function insert(url,alt){if(!safeImageUrl(url))throw new Error("请输入有效的图片地址");const start=textarea.selectionStart,end=textarea.selectionEnd;textarea.setRangeText("\n!["+String(alt||"图片").replace(/[\r\n\]]/g," ")+"]("+url+")\n",start,end,"end");textarea.oninput();textarea.focus()}
  document.getElementById("image-url").onclick=()=>{const url=prompt("请输入图片 URL");if(url)try{insert(url.trim(),"图片")}catch(e){notice(e.message,true)}};
  const file=document.getElementById("image-file");document.getElementById("image-upload").onclick=()=>file.click();file.onchange=()=>{const f=file.files[0];if(!f)return;if(!["image/png","image/jpeg","image/gif","image/webp"].includes(f.type)||f.size>1024*1024){notice("请选择不超过 1 MiB 的 PNG/JPEG/GIF/WebP 图片",true);return}const reader=new FileReader(),generation=epoch,nav=navigation;reader.onload=()=>{if(generation!==epoch||nav!==navigation||state.draft!==d)return;try{insert(String(reader.result),f.name)}catch(e){notice(e.message,true)}};reader.onerror=()=>{if(generation===epoch)notice("图片读取失败",true)};reader.readAsDataURL(f);file.value=""};
  document.getElementById("add-row").onclick=()=>{if(d.table.rows.length>=200){notice("最多支持 200 行",true);return}d.table.rows.push({name:"",cells:d.table.columns.map(()=>"")});markDirty();editableTable()};
  document.getElementById("add-col").onclick=()=>{if(d.table.columns.length>=30){notice("最多支持 30 列",true);return}d.table.columns.push("新列");d.table.rows.forEach(r=>r.cells.push(""));markDirty();editableTable()};
  document.getElementById("discard").onclick=()=>{if(!state.dirty||confirm("确定放弃未保存的修改？")){state.draft=structuredClone(state.content);state.dirty=false;showPage()}};
  document.getElementById("save-content").onclick=saveContent;
  editableTable();markDirty(false);
}
function markDirty(change=true){if(change)state.dirty=true;const el=document.getElementById("dirty");if(el)el.textContent=state.dirty?"有未保存的更改":""}
function moveTableItem(axis,from,to){
  const table=state.draft.table;
  const items=axis==="row"?table.rows:columnOrder(table);
  if(!Number.isInteger(to)||to<0||to>=items.length||to===from)return;
  items.splice(to,0,items.splice(from,1)[0]);
  if(axis==="col"){
    table.nameColumnIndex=items.indexOf(null);
    const columns=items.filter(c=>c!==null);
    table.columns=columns.map(c=>table.columns[c]);
    for(const row of table.rows)row.cells=columns.map(c=>row.cells[c]);
  }
  markDirty();
  editableTable();
  const handle=document.querySelector('#editable [data-move="'+axis+'"][data-index="'+to+'"]');
  handle.focus({preventScroll:true});
  handle.scrollIntoView({block:"nearest",inline:"nearest"});
}
function moveHandle(axis,index,count){
  if(count<2)return "";
  const label="移动第 "+(index+1)+(axis==="row"?" 行":" 列");
  return '<button type="button" class="move-handle" draggable="true" data-move="'+axis+'" data-index="'+index+'" aria-label="'+label+'" title="'+label+'（拖动、点击或按方向键）">'+icon("grip")+'</button>';
}
function choosePosition(handle,count){
  const {move:axis,index}=handle.dataset;
  const unit=axis==="row"?"行":"列";
  const dialog=document.createElement("dialog");
  dialog.setAttribute("aria-labelledby","move-title");
  dialog.innerHTML='<form method="dialog"><h2 id="move-title">'+handle.getAttribute("aria-label")+'</h2>'+
    '<label>移至第几'+unit+'（1–'+count+'）<input type="number" inputmode="numeric" required min="1" max="'+count+'" value="'+(Number(index)+1)+'" autofocus></label>'+
    '<div class="actions"><button type="button">取消</button><button class="primary" value="move">移动</button></div></form>';
  handle.closest("#editable").append(dialog);
  const input=dialog.querySelector("input");
  dialog.querySelector("button").onclick=()=>dialog.close();
  dialog.onclose=()=>{
    dialog.remove();
    if(dialog.returnValue==="move"&&handle.isConnected)moveTableItem(axis,Number(index),input.valueAsNumber-1);
  };
  dialog.showModal();
  input.select();
}
function bindReordering(grid){
  let drag=null,marker=null;
  function clearMarker(){
    marker?.classList.remove("drop-before","drop-after");
    marker=null;
  }
  function finish(){clearMarker();drag=null}
  grid.querySelectorAll("[data-move]").forEach(handle=>{
    const axis=handle.dataset.move,from=Number(handle.dataset.index);
    const row=axis==="row";
    handle.onclick=()=>choosePosition(handle,grid.querySelectorAll('[data-move="'+axis+'"]').length);
    handle.onkeydown=e=>{
      const delta=row?{ArrowUp:-1,ArrowDown:1}[e.key]:{ArrowLeft:-1,ArrowRight:1}[e.key];
      if(!delta)return;
      e.preventDefault();
      moveTableItem(axis,from,from+delta);
    };
    handle.ondragstart=e=>{
      drag={axis,from};
      e.dataTransfer.effectAllowed="move";
      e.dataTransfer.setData("application/x-panel-move",axis);
    };
    handle.ondragend=finish;
  });
  function targetIndex(target){
    const cell=target.closest("td,th");
    if(!cell)return -1;
    if(drag.axis==="row")return cell.closest("tbody tr")?.sectionRowIndex??-1;
    // Skip the row grip and the delete action.
    return cell.cellIndex>0&&cell.cellIndex<grid.rows[0].cells.length-1?cell.cellIndex-1:-1;
  }
  grid.ondragover=e=>{
    if(!drag)return;
    e.preventDefault();
    const to=targetIndex(e.target);
    clearMarker();
    if(to<0||to===drag.from){e.dataTransfer.dropEffect="none";return}
    e.dataTransfer.dropEffect="move";
    marker=drag.axis==="row"?grid.tBodies[0].rows[to]:grid.rows[0].cells[to+1];
    marker.classList.add(to<drag.from?"drop-before":"drop-after");
  };
  grid.ondragleave=e=>{if(!grid.contains(e.relatedTarget))clearMarker()};
  grid.ondrop=e=>{
    if(!drag)return;
    e.preventDefault();
    const {axis,from}=drag,to=targetIndex(e.target);
    finish();
    moveTableItem(axis,from,to);
  };
}
function editableTable(){
  const table=state.draft.table,el=document.getElementById("editable");
  const oldScroll=el.querySelector(".table-wrap")?.scrollLeft||0;
  const order=columnOrder(table);
  const minWidth=48+176+table.columns.length*194+84;
  const widths=order.map(c=>c===null?'<col style="width:176px">':'<col>').join("");
  const headers=order.map((c,pos)=>{
    const field=c===null?"节点名称":'<input aria-label="列名" data-col="'+c+'" value="'+esc(table.columns[c])+'">'+
      '<button type="button" class="danger" data-delete-col="'+c+'" title="删除列" aria-label="删除第 '+(pos+1)+' 列">×</button>';
    return '<th><div class="column-controls">'+moveHandle("col",pos,order.length)+field+'</div></th>';
  }).join("");
  const rows=table.rows.map((row,i)=>{
    const cells=order.map(c=>c===null
      ?'<td><textarea rows="2" aria-label="节点名称" data-name="'+i+'">'+esc(row.name)+'</textarea></td>'
      :'<td><textarea rows="2" aria-label="单元格" data-cell="'+i+','+c+'">'+esc(row.cells[c])+'</textarea></td>').join("");
    return '<tr><td>'+moveHandle("row",i,table.rows.length)+'</td>'+cells+
      '<td><button type="button" class="danger" data-delete-row="'+i+'" title="删除行" aria-label="删除第 '+(i+1)+' 行">删除</button></td></tr>';
  }).join("");
  el.innerHTML='<div class="table-wrap" tabindex="0" aria-label="节点表格编辑区"><table class="editable" style="min-width:'+minWidth+'px">'+
    '<colgroup><col style="width:48px">'+widths+'<col style="width:84px"></colgroup>'+
    '<thead><tr><th aria-label="行排序"></th>'+headers+'<th>操作</th></tr></thead><tbody>'+rows+'</tbody></table></div>';
  bindReordering(el.querySelector("table"));
  el.querySelector(".table-wrap").scrollLeft=oldScroll;
  el.querySelectorAll("[data-col]").forEach(i=>i.oninput=()=>{table.columns[Number(i.dataset.col)]=i.value;markDirty()});
  el.querySelectorAll("[data-name]").forEach(i=>i.oninput=()=>{table.rows[Number(i.dataset.name)].name=i.value;markDirty()});
  el.querySelectorAll("[data-cell]").forEach(i=>i.oninput=()=>{const [r,c]=i.dataset.cell.split(",").map(Number);table.rows[r].cells[c]=i.value;markDirty()});
  el.querySelectorAll("[data-delete-col]").forEach(b=>b.onclick=()=>{const i=Number(b.dataset.deleteCol);if(!confirm("删除该列及其所有单元格？"))return;if(i<table.nameColumnIndex)table.nameColumnIndex--;table.columns.splice(i,1);table.rows.forEach(r=>r.cells.splice(i,1));markDirty();editableTable()});
  el.querySelectorAll("[data-delete-row]").forEach(b=>b.onclick=()=>{if(!confirm("删除该行？"))return;table.rows.splice(Number(b.dataset.deleteRow),1);markDirty();editableTable()});
}
let savingEpoch=-1;
async function saveContent(){
  const generation=epoch,nav=navigation;if(savingEpoch===generation)return;const d=structuredClone(state.draft);
  if(new TextEncoder().encode(d.text||"").length>1900000||new TextEncoder().encode(JSON.stringify(d.table)).length>1900000){notice("展示内容过大，请缩小图片或改用外部图片地址",true);return}
  if(d.subscriptionLinkPrefix&&!safeSubscription(d.subscriptionLinkPrefix,state.user)){notice("订阅前缀必须为有效的 HTTP 或 HTTPS 地址",true);return}
  savingEpoch=generation;const view=document.getElementById("view");view.querySelectorAll("input,textarea,button").forEach(el=>el.disabled=true);
  try{
    const data=await api("/api/admin/content","PUT",{textTitle:d.textTitle,tableTitle:d.tableTitle,text:d.text,table:d.table,subscriptionLinkPrefix:(d.subscriptionLinkPrefix||"").trim()});
    if(generation!==epoch)return;state.content=data;state.draft=structuredClone(data);state.dirty=false;state.nodes=null;state.prefix=data.subscriptionLinkPrefix||"";
    if(nav===navigation&&state.page==="content"){showPage();notice("展示内容已保存")}else if(state.page==="home")showPage();else if(state.page==="nodes")openPage("nodes");
  }catch(error){handleError(error,generation)}finally{if(savingEpoch===generation)savingEpoch=-1;if(generation===epoch&&nav===navigation)view.querySelectorAll("input,textarea,button").forEach(el=>el.disabled=false)}
}
window.addEventListener("beforeunload",e=>{if(state.dirty){e.preventDefault();e.returnValue=""}});
async function init(){const generation=++epoch;try{const data=await api("/api/home");if(generation!==epoch)return;state.user=data.user;state.prefix=data.subscriptionLinkPrefix||"";mount()}catch(e){if(generation!==epoch)return;if(e.status===401)showLogin();else{root.innerHTML='<main class="center"><section class="card stack"><h2>暂时无法连接</h2><p class="muted">'+esc(e.message)+'</p><button id="retry-init">重试</button><button id="login-instead">前往登录</button></section></main>';document.getElementById("retry-init").onclick=init;document.getElementById("login-instead").onclick=()=>{reset();showLogin()}}}}
init();
