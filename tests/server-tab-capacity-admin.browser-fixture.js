// Render the real settings components against the isolated H3 application
// proxied by the test Vite server. All credentials/state below are synthetic.
import {createApp,h,reactive,vaporInteropPlugin,nextTick} from 'vue';
import SettingsView from '/web/src/SettingsView.vue';
import '/web/src/style.css';
const result=document.querySelector('#result');
const check=(ok,what)=>{if(!ok)throw Error(what);};
const wait=async(fn,what)=>{
  for(let i=0;i<250;i++){if(fn())return;await new Promise(r=>setTimeout(r,20));}
  throw Error(what);
};
const page=document.querySelector('#settings');
let csrf='',gets=0,posts=0,error='',holdNextRead;
const request=async(path,method='GET',data)=>{
  if(path==='/admin/server-tab-capacity')method==='GET'?gets++:posts++;
  const res=await fetch('/api'+path,{method,headers:{'Content-Type':'application/json',...(csrf&&{'X-CSRF-Token':csrf})},
    ...(data!==undefined&&{body:JSON.stringify(data)})});
  const body=await res.json();
  if(!res.ok)throw Error(body.message||body.error||String(res.status));
  if(path==='/admin/server-tab-capacity'&&method==='GET'&&holdNextRead){
    const hold=holdNextRead;holdNextRead=undefined;hold.entered=true;await hold.gate;
  }
  return body;
};
const login=async(username)=>{
  const r=await request('/auth/login','POST',{username,password:'synthetic-capacity-admin-password'});
  csrf=r.csrfToken;return r.user;
};
const state=reactive({tab:'scheduler',user:null});
const mount=()=>createApp({render:()=>h(SettingsView,{
  api:request,config:{scheduler:{globalSlots:3,perEmployeeSlots:2}},models:[],employees:[],
  userId:state.user?.id,admin:state.user?.role==='admin',canExecute:state.user?.role!=='viewer',tab:state.tab,
  onTab:v=>state.tab=v,onError:v=>error=String(v),
})}).use(vaporInteropPlugin).mount(page);
const card=()=>document.querySelector('.server-tab-capacity');
const field=()=>card()?.querySelector('input');
const button=text=>[...card().querySelectorAll('button')].find(b=>b.textContent.trim()===text);
const choose=text=>{const b=[...page.querySelectorAll('.settings-nav button')].find(b=>b.textContent.trim()===text);check(b,'missing settings navigation '+text);b.click();};
const input=value=>{field().value=value;field().dispatchEvent(new Event('input',{bubbles:true}));};
const status=()=>card()?.textContent||'';
const settled=()=>!field()?.disabled;
try{
  // The viewer role is obtained from the real auth endpoint. The scheduler
  // section is never exposed, not just disabled after opening.
  state.user=await login('cap-viewer');
  const nonAdmin=createApp({render:()=>h(SettingsView,{api:request,userId:state.user.id,admin:false,canExecute:false,tab:'scheduler',employees:[]})}).use(vaporInteropPlugin);
  nonAdmin.mount(page);await nextTick();
  check(!card()&&![...page.querySelectorAll('.settings-nav button')].some(b=>b.textContent.trim()==='任务调度'),'viewer gained admin capacity settings');
  nonAdmin.unmount();
  state.user=await login('cap-admin');check(state.user.role==='admin','real admin login');
  mount();
  await wait(()=>field()&&settled(),'initial live capacity failed to load');
  check(status().includes('当前生效')&&status().includes('2 个标签')&&field().value==='','initial true running/fallback');
  const before=posts;
  input('0');button('保存容量').click();await nextTick();
  check(error.includes('1–10000')&&posts===before,'invalid UI capacity sent to API');
  error='';input('20');button('保存容量').click();
  await wait(()=>settled()&&status().includes('服务器下次重启后将采用 20 个标签'),'real pending saved value missing');
  check(status().includes('当前仅限制已受管的服务器预览标签')&&status().includes('2 个标签'),'pending restart hid actual preview-only scope');
  // SettingsView uses visited + v-show. Changing persisted settings from
  // another admin operation while the page is hidden must update the status
  // on revisit but preserve the user's unsaved local draft.
  input('21');const beforeReturn=gets;
  // Capture an actual old HTTP result while the first GET remains in
  // flight to the component. Returning to the setting must not silently
  // drop the new refresh just because that old request is still busy.
  const held={entered:false};held.gate=new Promise(resolve=>{held.release=resolve;});
  holdNextRead=held;button('刷新状态').click();
  await wait(()=>held.entered,'old capacity GET was not held');
  choose('场景模型');
  await wait(()=>card()&&!card().getClientRects().length,'settings section did not hide');
  await request('/admin/server-tab-capacity','POST',{limit:18});
  choose('任务调度');await nextTick();held.release();
  await wait(()=>card().getClientRects().length&&settled()&&status().includes('服务器下次重启后将采用 18 个标签'),'revisit failed to reread actual config despite older in-flight result');
  check(gets>beforeReturn&&field().value==='21','revisit overwrote local draft');
  const beforeRefresh=gets;button('刷新状态').click();await nextTick();
  await wait(()=>gets>beforeRefresh&&settled()&&!button('保存容量').disabled,'manual status refresh absent');
  check(field().value==='21','manual refresh lost draft');
  button('保存容量').click();
  await wait(()=>settled()&&status().includes('服务器下次重启后将采用 21 个标签'),'retained draft did not persist');
  input('');button('保存容量').click();
  await wait(()=>settled()&&!status().includes('服务器下次重启后将采用')&&status().includes('沿用部署默认'),'blank did not restore deployment fallback');
  // Leave a representative pending state for the real screenshot.
  input('20');button('保存容量').click();
  await wait(()=>settled()&&status().includes('服务器下次重启后将采用 20 个标签'),'representative pending state missing');
  for(const node of [page,document.querySelector('.settings-content'),card(),field(),card().querySelector('.capacity-actions')])
    check(node.scrollWidth<=node.clientWidth+1,'capacity settings overflow: '+node.className);
  card().scrollIntoView({block:'center'});await nextTick();
  check(card().getBoundingClientRect().width>200,'capacity card not visible at this viewport');
  result.textContent='PASS';
}catch(e){result.textContent=String(e?.stack||e);}
