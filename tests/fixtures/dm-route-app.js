import {createVaporApp} from "vue";
import App from "/web/src/App.vue";
import "/web/src/style.css";

const report=document.querySelector("#result"),f=window.__route;
try{
  const auth=await fetch("/api/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({username:"matter-owner",password:f.password})});
  if(!auth.ok)throw Error("fixture login failed");
  history.replaceState(null,"","/employees/"+f.id);
  createVaporApp(App).mount("#app");
  const stop=performance.now()+30000,expected=f.expected||1;
  const matching=()=>[...document.querySelectorAll(".chat-message.user")].filter(row=>row.innerText.includes(f.request));
  while(performance.now()<stop&&matching().length!==expected)await new Promise(r=>setTimeout(r,40));
  const rows=matching();
  if(rows.length!==expected)throw Error("expected each original content bubble once; got "+rows.length+"; "+document.body.innerText.slice(0,400));
  if(rows.some(row=>!row.getBoundingClientRect().width))throw Error("bubble not actually displayed");
  if(f.quoteTargets){
    const previews=rows.map(row=>row.querySelector(".chat-quote"));
    if(previews.some(p=>!p)||previews[0].innerText!==previews[1].innerText)throw Error("fixture must use identical visible previews");
    for(const [i,target] of f.quoteTargets.entries()){
      const row=matching()[i];row.querySelector(".chat-quote").click();
      const end=performance.now()+5000;
      while(performance.now()<end&&document.activeElement?.dataset.messageSeq!==String(target))await new Promise(r=>setTimeout(r,40));
      if(document.activeElement?.dataset.messageSeq!==String(target))throw Error("quote jumped to the wrong receipt "+target);
    }
    matching().at(-1).scrollIntoView({block:"center",behavior:"instant"});
  }
  report.textContent="PASS";
}catch(e){report.textContent="FAIL: "+String(e);}
