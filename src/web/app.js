"use strict";
(function(){
var TZ="Asia/Kolkata";
var $=function(id){return document.getElementById(id)};
var MAXLEGS=4;
var legs=[];
var lastRequest=null;

function h(tag,attrs,children){
  var el=document.createElement(tag);
  if(attrs){for(var k in attrs){
    if(k==="class")el.className=attrs[k];
    else if(k==="text")el.textContent=attrs[k];
    else if(k.slice(0,2)==="on")el.addEventListener(k.slice(2),attrs[k]);
    else if(attrs[k]!==false&&attrs[k]!=null)el.setAttribute(k,attrs[k]===true?"":attrs[k]);
  }}
  (children||[]).forEach(function(c){if(c==null)return;el.appendChild(typeof c==="string"?document.createTextNode(c):c)});
  return el;
}
function fmtTime(ms){return new Intl.DateTimeFormat("en-GB",{timeZone:TZ,hour:"2-digit",minute:"2-digit",hour12:false}).format(new Date(ms))}
function fmtDay(ms){return new Intl.DateTimeFormat("en-GB",{timeZone:TZ,weekday:"short",day:"numeric",month:"short"}).format(new Date(ms))}
function fmtDT(ms){return fmtDay(ms)+" "+fmtTime(ms)}
function dur(min){var m=Math.round(Math.abs(min)),hh=Math.floor(m/60),r=m%60;return hh?(r?hh+" h "+r+" min":hh+" h"):r+" min"}
function pct(p){return Math.min(99,Math.max(1,Math.round(p*100)))}
function istToday(){return new Intl.DateTimeFormat("en-CA",{timeZone:TZ}).format(new Date())}
function addDays(d,n){var t=new Date(d+"T12:00:00Z");t.setUTCDate(t.getUTCDate()+n);return t.toISOString().slice(0,10)}
function hhmm(s){if(!s)return null;var p=s.split(":");return +p[0]*60+ +p[1]}

function api(path,opt){
  opt=opt||{};
  var o={method:opt.method||"GET",headers:{}};
  if(opt.body){o.headers["content-type"]="application/json";o.body=JSON.stringify(opt.body)}
  if(opt.token)o.headers["authorization"]="Bearer "+opt.token;
  return fetch((window.FOG_API_BASE||"")+path,o).then(function(r){
    return r.json().catch(function(){return {error:"Unexpected response"}}).then(function(j){
      if(!r.ok){var err=new Error(j.error||("Request failed ("+r.status+")"));err.status=r.status;throw err}
      return j;
    });
  });
}

/* ---------- storage (best effort) ---------- */
function store(){try{return JSON.parse(localStorage.getItem("fogmode.journeys")||"[]")}catch(e){return []}}
function saveStore(v){try{localStorage.setItem("fogmode.journeys",JSON.stringify(v))}catch(e){}}

/* ---------- health ---------- */
function loadHealth(){
  api("/api/health").then(function(j){
    var p=$("health");p.className="pill "+(j.ok?"ok":"warn");
    var t;
    if(!j.providerConfigured)t="data provider not configured";
    else if(j.ingest&&j.ingest.ageMin!=null)t="live feed updated "+(j.ingest.ageMin<2?"just now":dur(j.ingest.ageMin)+" ago");
    else t="live feed starting up";
    $("healthTxt").textContent=t;
    var e=j.model&&j.model.evaluation,n=j.model&&j.model.calibratedSamples;
    var box=$("acc");box.textContent="";
    if(e){
      box.appendChild(h("p",{text:"Latest scored day ("+e.date+"): "+e.samples+" forecasts. Average error "+Math.round(e.maeMin)+" min versus "+Math.round(e.baselineMaeMin)+" min for the naive guess \"tomorrow equals today\". The 80% upper estimate held "+pct(e.coverage80)+"% of the time (target 80%)."}));
    }else{
      box.appendChild(h("p",{text:"No forecasts have been scored yet. Accuracy numbers appear here after the first full day of watched journeys."}));
    }
    if(n)box.appendChild(h("p",{text:"Model has learned from "+n.lag1+" next-day observations so far."}));
    if(j.quota&&j.quota.remainingMonth!=null)box.appendChild(h("p",{text:"Data-provider requests left this month: "+j.quota.remainingMonth.toLocaleString("en-IN")+"."}));
  }).catch(function(){$("health").className="pill warn";$("healthTxt").textContent="backend not reachable"});
}

/* ---------- legs form ---------- */
function newLeg(prev){
  var date=prev&&prev.date?prev.date:addDays(istToday(),1);
  return {train:"",info:null,from:"",to:"",date:date,err:"",loading:false};
}
function renderLegs(){
  var root=$("legs");root.textContent="";
  legs.forEach(function(L,i){
    var nameEl=h("div",{class:"train-name",id:"nm"+i,text:L.loading?"Looking up…":(L.info?L.info.number+" "+L.info.name:"")});
    var trainIn=h("input",{id:"tn"+i,value:L.train,inputmode:"numeric",autocomplete:"off",placeholder:"e.g. 12303",maxlength:"20","aria-describedby":"nm"+i,
      onchange:function(e){L.train=e.target.value.trim();lookup(i)}});
    var opts=function(sel,boarding){
      return (L.info?L.info.route:[]).map(function(s){
        var t=boarding?(s.dep?"  dep "+s.dep:""):(s.arr?"  arr "+s.arr:"");
        return h("option",{value:s.code,selected:s.code===sel,text:s.name+" ("+s.code+")"+t});
      });
    };
    var from=h("select",{id:"fr"+i,disabled:!L.info,"aria-label":"Boarding station for train "+(i+1),onchange:function(e){L.from=e.target.value;suggest(i)}},opts(L.from,true));
    var to=h("select",{id:"to"+i,disabled:!L.info,"aria-label":"Getting-off station for train "+(i+1),onchange:function(e){L.to=e.target.value;suggest(i+1)}},opts(L.to,false));
    var date=h("input",{type:"date",id:"dt"+i,value:L.date,onchange:function(e){L.date=e.target.value}});
    var card=h("div",{class:"card leg"},[
      h("div",{class:"leg-head"},[h("span",{class:"badge",text:"Train "+(i+1)}),
        legs.length>2?h("button",{class:"link",type:"button",text:"Remove","aria-label":"Remove train "+(i+1),onclick:function(){legs.splice(i,1);renderLegs()}}):null]),
      h("div",{class:"grid"},[
        h("div",{class:"full"},[h("label",{for:"tn"+i,text:"Train number"}),trainIn,nameEl]),
        h("div",null,[h("label",{for:"fr"+i,text:i===0?"Boarding at":"Changing at"}),from]),
        h("div",null,[h("label",{for:"to"+i,text:"Getting off at"}),to]),
        h("div",{class:"full"},[h("label",{for:"dt"+i,text:"Date you board"}),date]),
      ]),
      L.err?h("div",{class:"err",role:"alert",text:L.err}):null,
    ]);
    root.appendChild(card);
  });
  $("addLeg").hidden=legs.length>=MAXLEGS;
}
function lookup(i){
  var L=legs[i];L.err="";L.info=null;
  if(!/^[0-9A-Za-z_\/-]{1,20}$/.test(L.train)){L.err=L.train?"That does not look like a train number.":"";renderLegs();return}
  L.loading=true;renderLegs();
  api("/api/trains/"+encodeURIComponent(L.train)).then(function(info){
    L.info=info;L.loading=false;
    var r=info.route;
    var prev=legs[i-1];
    var want=prev&&prev.to;
    var fromCode=want&&r.some(function(s){return s.code===want})?want:r[0].code;
    L.from=fromCode;
    var fi=r.findIndex(function(s){return s.code===fromCode});
    L.to=r[Math.min(r.length-1,Math.max(fi+1,r.length-1))].code;
    suggest(i);renderLegs();
  }).catch(function(e){L.loading=false;L.err=e.message;renderLegs()});
}
/* Suggest the boarding date of leg i from the arrival of leg i-1 */
function suggest(i){
  var L=legs[i],P=legs[i-1];
  if(!L||!P||!P.info||!L.info)return;
  var pf=P.info.route.find(function(s){return s.code===P.from}),pt=P.info.route.find(function(s){return s.code===P.to});
  var lf=L.info.route.find(function(s){return s.code===L.from});
  if(!pf||!pt||!lf)return;
  var arrDate=addDays(P.date,(pt.arrDay||1)-(pf.depDay||pf.arrDay||1));
  var a=hhmm(pt.arr),d=hhmm(lf.dep);
  L.date=(a!=null&&d!=null&&d<a)?addDays(arrDate,1):arrDate;
  renderLegs();
}

/* ---------- results ---------- */
var CLASS_LABEL={safe:"Looks safe","watch":"Tight","risky":"At risk","likely-miss":"Likely to miss"};
function verdict(a){
  var txt={safe:"Good news: every connection looks safe.",watch:"Mostly fine, but one connection is tight.",risky:"Heads up: you are at risk of missing a connection.","likely-miss":"You will most likely miss a connection. See what to take instead."}[a.overall];
  return h("div",{class:"verdict v-"+a.overall,role:"status",text:txt});
}
function stamp(ms,ref){return fmtDay(ms)===fmtDay(ref)?fmtTime(ms):fmtDay(ms)+" "+fmtTime(ms)}
function delayTxt(m){m=Math.round(m);return m<=0?"on time":"+"+dur(m)}
/* Cushion bar: the bar shows markers only; every time is written out in the key below, so labels can never collide. */
function timeline(c){
  var r=c.risk,sched=c.arriving.to.schedMs,depart=c.departing.from.schedMs,need=c.minTransferMin;
  var mins=function(ms){return ms/60000};
  var deadline=mins(depart-sched)-need;            /* latest arrival delay (min) that still makes the connection */
  var exp=Math.max(0,mins(r.arrivalP50Ms-sched));
  var worst=Math.max(exp,mins(r.arrivalP90Ms-sched));
  var span=Math.max(worst,15)*1.15;
  var lo=Math.min(0,deadline);
  var compress=deadline>span*3;                    /* long layover: break the axis so the delay window stays readable */
  var hi=compress?span:Math.max(span,deadline)*1.08;
  var clamp=function(x){return Math.max(0,Math.min(100,x))};
  var pos=function(d){return clamp((d-lo)/(hi-lo)*(compress?42:100))};
  var dlPos=compress?100:pos(deadline);
  var spare=deadline-exp;
  var note=spare>=0?"If it runs as expected you have "+dur(spare)+" to spare.":"Expected arrival is "+dur(-spare)+" after the last arrival that still works.";

  var track=h("div",{class:"tl2-track",role:"img","aria-label":"Arrival timeline. Expected arrival "+stamp(r.arrivalP50Ms,sched)+", last arrival that still makes the connection "+stamp(depart-need*60000,sched)+". "+note});
  var put=function(cls,l,w){var e=h("div",{class:cls});e.style.setProperty("--l",l+"%");if(w!=null)e.style.setProperty("--w",w+"%");track.appendChild(e);return e};
  put("tl2-safe",0,dlPos);
  if(dlPos<100)put("tl2-late",dlPos);
  put("tl2-band",pos(exp),Math.max(1,pos(worst)-pos(exp)));
  if(compress){var br=h("div",{class:"tl2-break",text:"//","aria-hidden":"true"});track.appendChild(br)}
  put("tl2-tick sch",pos(0));
  put("tl2-tick dl",dlPos);
  put("tl2-tick exp",pos(exp));

  var item=function(cls,label,value,sub){return h("div",{class:"tl2-k "+cls},[h("span",{class:"tl2-kl",text:label}),h("b",{text:value}),sub?h("span",{class:"tl2-ks",text:sub}):null])};
  var key=h("div",{class:"tl2-key"},[
    item("sch","Scheduled arrival",stamp(sched,sched)),
    item("exp","Expected arrival",stamp(r.arrivalP50Ms,sched),delayTxt(exp)),
    item("wst","Likely worst case",stamp(r.arrivalP90Ms,sched),delayTxt(worst)+" (1 in 10)"),
    item("dl","Last arrival that works",stamp(depart-need*60000,sched),"train leaves "+stamp(depart,sched)+", change takes "+need+" min"),
  ]);
  var noteEl=h("p",{class:"tl2-note"},[document.createTextNode(spare>=0?"If it runs as expected you have ":"Expected arrival is "),h("b",{text:dur(Math.abs(spare))}),document.createTextNode(spare>=0?" to spare.":" after the last arrival that still works.")]);
  return h("div",{class:"tl2"},[track,key,noteEl]);
}
function altBlock(a,rec){
  return h("div",{class:"alt"+(rec?" rec":"")},[
    rec?h("div",{class:"rec-tag",text:"Recommended"}):null,
    h("div",{class:"t"},[h("span",{class:"mono",text:a.train})," "+a.trainName+" from "+a.boardStation.name]),
    h("div",{class:"m",text:(a.kind==="earlier-first-leg"?"Leave earlier: departs ":"Departs ")+fmtDT(a.depSchedMs)+" · "+pct(a.pCatch)+"% chance you make it"}),
    h("div",{class:"m",text:"Reaches "+a.alightStation.name+" around "+fmtDT(a.arrivalP50Ms)+" (80% sure by "+fmtTime(a.arrivalP80Ms)+")"+(a.confidence==="low"?" · low confidence":"")}),
  ]);
}
function connCard(c){
  var r=c.risk;
  var card=h("div",{class:"card c-"+r.class},[
    h("div",{class:"conn-top"},[
      h("div",null,[h("h3",{text:"Change at "+c.station.name}),
        h("div",{class:"muted",text:c.arriving.train+" "+c.arriving.trainName+" → "+c.departing.train+" "+c.departing.trainName})]),
      h("div",{class:"pct","aria-label":pct(r.pMiss)+" percent chance of missing"},[document.createTextNode(pct(r.pMiss)+"%"),h("small",{text:"chance you miss it · "+CLASS_LABEL[r.class]})]),
    ]),
    (function(){var b=h("div",{class:"bar"},[h("i")]);b.firstChild.style.setProperty("--w",Math.max(2,pct(r.pMiss))+"%");return b})(),
    h("p",{text:c.headline,class:"conn-head"}),
    timeline(c),
  ]);
  if(c.reasons.length){card.appendChild(h("ul",{class:"why"},c.reasons.map(function(t){return h("li",{text:t})})))}
  if(c.recommendation){
    card.appendChild(h("h3",{text:"What to take instead",class:"alt-h"}));
    card.lastChild.style.marginTop="14px";
    card.appendChild(altBlock(c.recommendation,true));
    c.alternatives.filter(function(a){return a!==c.recommendation&&!(a.train===c.recommendation.train&&a.date===c.recommendation.date)}).slice(0,2).forEach(function(a){card.appendChild(altBlock(a,false))});
    card.appendChild(h("div",{class:"hint",text:"Check ticket validity, refund rules and seat availability before switching. Fog Mode does not check them."}));
  }else if(r.class==="watch"&&c.alternatives.length){
    card.appendChild(h("h3",{text:"Safer backups if you would rather not risk it",class:"alt-h"}));
    card.lastChild.style.marginTop="14px";
    c.alternatives.slice(0,3).forEach(function(a){card.appendChild(altBlock(a,false))});
    card.appendChild(h("div",{class:"hint",text:"Your plan is probably fine. These are only for peace of mind. Check ticket validity and seat availability first; Fog Mode does not."}));
  }else if(r.class!=="safe"){
    card.appendChild(h("div",{class:"hint",text:c.alternatives.length?"None of the alternatives we checked is clearly better than your plan.":"No alternative train could be confirmed (see the data notes below, if any)."}));
  }
  return card;
}
function renderResult(a,who){
  var root=$("result");root.textContent="";
  root.appendChild(verdict(a));
  a.connections.forEach(function(c){root.appendChild(connCard(c))});
  var foot=h("div",{class:"notes"});
  var cl=a.confidence;
  foot.appendChild(h("div",{class:"conf",text:"Confidence: "+cl+(cl==="low"?" (little recent running data for at least one train yet)":"")+". Generated "+fmtDT(a.generatedAt)+" IST."}));
  a.notes.forEach(function(n){foot.appendChild(h("div",{text:"• "+n}))});
  root.appendChild(foot);
  $("watchBox").hidden=!!who;
  root.scrollIntoView({behavior:window.matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth",block:"start"});
}

function collect(){
  var out=[];
  for(var i=0;i<legs.length;i++){
    var L=legs[i];
    if(!L.info){throw new Error("Enter a valid train number for train "+(i+1)+".")}
    if(!L.date){throw new Error("Pick the boarding date for train "+(i+1)+".")}
    out.push({train:L.info.number,from:L.from,to:L.to,date:L.date});
  }
  return out;
}
function go(){
  $("formErr").textContent="";
  var legsReq;
  try{legsReq=collect()}catch(e){$("formErr").textContent=e.message;return}
  var min=+$("minT").value;
  lastRequest={legs:legsReq,minTransferMin:min};
  var btn=$("go");btn.disabled=true;
  var res=$("result");res.textContent="";
  res.appendChild(h("div",{class:"card"},[h("span",{class:"spin"}),"Reading today's running status, delay history and the fog forecast…"]));
  api("/api/advice",{method:"POST",body:lastRequest}).then(function(a){renderResult(a)}).catch(function(e){
    res.textContent="";$("formErr").textContent=e.message;
  }).then(function(){btn.disabled=false});
}

/* ---------- watching ---------- */
function watch(){
  var msg=$("watchMsg");msg.className="hint";msg.textContent="";
  var email=$("email").value.trim();
  if(!lastRequest){msg.textContent="Check your connections first.";return}
  if(!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)){msg.className="err";msg.textContent="Enter a valid e-mail address.";return}
  var b=$("watch");b.disabled=true;
  api("/api/journeys",{method:"POST",body:{legs:lastRequest.legs,minTransferMin:lastRequest.minTransferMin,email:email}}).then(function(j){
    var s=store();s.push({id:j.id,token:j.token,label:lastRequest.legs.map(function(l){return l.train}).join(" → "),date:lastRequest.legs[0].date,expiresAt:j.expiresAt});saveStore(s);
    msg.textContent="Watching. Open the confirmation e-mail from AWS Notifications and click Confirm subscription; alerts start after that. (Check spam.)";
    renderMine();
  }).catch(function(e){msg.className="err";msg.textContent=e.message}).then(function(){b.disabled=false});
}
/* Journeys end on the server 6 h after the last arrival; forget them here too (older entries without
   expiresAt are kept until a week after the first train). */
function pruneEnded(){
  var now=Date.now(),cut=addDays(istToday(),-7);
  var s=store(),keep=s.filter(function(j){return j.expiresAt?j.expiresAt>now:j.date>=cut});
  if(keep.length!==s.length)saveStore(keep);
}
function forgetJourney(id){saveStore(store().filter(function(x){return x.id!==id}));renderMine()}
function renderMine(){
  pruneEnded();
  var s=store(),box=$("mine"),list=$("mineList");
  list.textContent="";box.hidden=s.length===0;
  s.forEach(function(j){
    var row=h("div",{class:"row",},[
      h("div",null,[h("b",{class:"mono",text:j.label}),h("div",{class:"muted",text:"first train on "+j.date})]),
      h("button",{type:"button",text:"Check now",onclick:function(){
        $("formErr").textContent="";
        api("/api/journeys/"+encodeURIComponent(j.id),{token:j.token}).then(function(r){renderResult(r.advice,true)}).catch(function(e){
          if(e.status===404){forgetJourney(j.id);$("formErr").textContent="That journey is no longer being watched (it has ended or was stopped), so it was removed from this list."}
          else $("formErr").textContent=e.message;
        });
      }}),
      h("button",{type:"button",text:"Stop watching",onclick:function(){
        /* Forget the token only once the server has deleted the journey (or no longer has it): dropping it after a
           network error would leave alerts running with no way left to stop them from this page. */
        var forget=function(){forgetJourney(j.id)};
        api("/api/journeys/"+encodeURIComponent(j.id),{method:"DELETE",token:j.token}).then(forget,function(e){
          if(e.status===404)forget();
          else $("formErr").textContent="Could not stop watching right now ("+e.message+"). Please try again.";
        });
      }}),
    ]);
    list.appendChild(row);
  });
}

/* ---------- boot ---------- */
/* Clickjacking guard: some hosts (Amplify without custom headers) cannot send frame-ancestors / X-Frame-Options,
   so refuse to run inside another site's frame and offer a direct link instead. */
if(window.top!==window.self){
  var wrap=document.querySelector(".wrap");wrap.textContent="";
  wrap.appendChild(h("p",{class:"card"},["Fog Mode does not run inside other sites. ",h("a",{href:location.href,target:"_blank",rel:"noopener noreferrer",text:"Open Fog Mode directly"}),"."]));
  return;
}
legs=[newLeg(),newLeg()];
renderLegs();renderMine();loadHealth();
$("addLeg").addEventListener("click",function(){if(legs.length<MAXLEGS){legs.push(newLeg(legs[legs.length-1]));renderLegs()}});
$("go").addEventListener("click",go);
$("watch").addEventListener("click",watch);
})();
