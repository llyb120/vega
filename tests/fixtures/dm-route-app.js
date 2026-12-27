import {createVaporApp} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";

const report=document.querySelector("#result"),f=window.__route;
try{
  const auth=await fetch("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:"matter-owner",password:f.password})});
  if(!auth.ok)throw Error("fixture login failed");
  history.replaceState(null,"","/employees/"+f.id);
  createVaporApp(App).mount("#app");
  const stop=performance.now()+30000;
  while(performance.now()<stop&&!document.querySelector(".chat-message.user")?.innerText.includes(f.request))await new Promise(r=>setTimeout(r,40));
  const rows=[...document.querySelectorAll(".chat-message.user")].filter(row=>row.innerText.includes(f.request));
  if(rows.length!==1)throw Error("expected one exact original content bubble; got "+rows.length+"; "+document.body.innerText.slice(0,400));
  if(!rows[0].getBoundingClientRect().width)throw Error("bubble not actually displayed");
  report.textContent="PASS";
}catch(e){report.textContent="FAIL: "+String(e);}
