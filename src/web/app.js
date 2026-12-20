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
var DOWS=["sun","mon","tue","wed","thu","fri","sat"];
var timers={};
function dowOf(d){return DOWS[new Date(d+"T12:00:00Z").getUTCDay()]}
function dayLabel(d){return new Intl.DateTimeFormat("en-GB",{timeZone:"UTC",weekday:"short",day:"numeric",month:"short"}).format(new Date(d+"T12:00:00Z"))}
function cap(s){return s.charAt(0).toUpperCase()+s.slice(1)}
function runDaysText(rd){return !rd||!rd.length||rd.length===7?"runs daily":"runs "+rd.map(cap).join(", ")}
function idx(L,code){return L.info?L.info.route.findIndex(function(s){return s.code===code}):-1}
function stopOf(L,code){var k=idx(L,code);return k<0?null:L.info.route[k]}
function smooth(){return window.matchMedia("(prefers-reduced-motion: reduce)").matches?"auto":"smooth"}
function newLeg(prev){
  var date=prev&&prev.date?prev.date:addDays(istToday(),1);
  /* looked: the number last looked up; auto: change station chosen automatically for this leg */
  return {train:"",info:null,from:"",to:"",date:date,err:"",loading:false,looked:"",auto:"",
    want:null,pinFrom:false,find:{open:false,from:null,to:null,res:null,loading:false,err:""}};
}
/* The run a leg rides starts (depDay - 1) days before boarding; warn early if the train does not run that day. */
function runWarning(L){
  var b=stopOf(L,L.from),rd=L.info&&L.info.runDays;
  if(!b||!L.date||!rd||!rd.length||rd.length===7)return null;
  var start=addDays(L.date,-((b.depDay||1)-1));
  if(rd.indexOf(dowOf(start))>=0)return null;
  return "Train "+L.info.number+" does not run on "+dayLabel(start)+(start!==L.date?" (the day its run starts)":"")+": it "+runDaysText(rd)+". Check the date.";
}
/* Keep "getting off" after "boarding" on the same train. */
function fixTo(L){
  if(!L.info)return;
  var r=L.info.route;
  if(idx(L,L.from)<0)L.from=r[0].code;
  if(idx(L,L.to)<=idx(L,L.from))L.to=r[r.length-1].code;
}
function minsOfDay(t){var p=t.split(":");return +p[0]*60+ +p[1]}
/* Where train P hands over to train L: of the stations both serve (after P's boarding station, where L departs
   and still goes on), pick the one with the shortest wait that is at least the change time you chose. */
function pickInterchange(P,L){
  var need=+$("minT").value||20,pr=P.info.route,lr=L.info.route,best=null;
  for(var i=Math.max(0,idx(P,P.from))+1;i<pr.length;i++){
    var a=pr[i];if(!a.arr)continue;
    var j=idx(L,a.code);
    if(j<0||j>=lr.length-1||!lr[j].dep)continue;
    var wait=((minsOfDay(lr[j].dep)-minsOfDay(a.arr))%1440+1440)%1440;
    if(wait<need)wait+=1440;
    if(!best||wait<=best.wait)best={code:a.code,wait:wait};
  }
  return best&&best.code;
}
/* Make leg i start where leg i-1 ends (the change happens at one station). */
function link(i){
  var P=legs[i-1],L=legs[i];
  if(!P||!L||!P.info||!L.info)return;
  var j=idx(L,P.to),usable=j>=0&&j<L.info.route.length-1&&!!L.info.route[j].dep&&idx(P,P.to)>idx(P,P.from);
  if(L.pinFrom&&idx(P,L.from)>idx(P,P.from)){P.to=L.from;L.auto=""}
  else if(usable){if(L.from!==P.to){L.from=P.to;L.auto=""}}
  else{var c=pickInterchange(P,L);if(c){P.to=c;L.from=c;L.auto=c}}
  fixTo(L);
  suggest(i,true);
}
function lookup(i,force){
  var L=legs[i];if(!L)return Promise.resolve();
  var t=L.train;
  if(!force&&t&&t===L.looked&&(L.info||L.loading))return Promise.resolve();
  L.err="";
  if(!t){L.info=null;L.looked="";renderLegs();return Promise.resolve()}
  if(!/^[0-9A-Za-z_\/-]{1,20}$/.test(t)){L.info=null;L.looked="";L.err="That does not look like a train number.";renderLegs();return Promise.resolve()}
  L.loading=true;L.looked=t;L.info=null;renderLegs();
  return api("/api/trains/"+encodeURIComponent(t)).then(function(info){
    if(L.train!==t)return; /* the number was edited while this lookup ran */
    L.info=info;L.loading=false;L.auto="";
    L.pinFrom=false;
    if(L.want){ /* stations chosen in "find trains by station" */
      if(idx(L,L.want.from)>=0){L.from=L.want.from;L.pinFrom=true}
      if(idx(L,L.want.to)>idx(L,L.from))L.to=L.want.to;
      L.want=null;
    }
    fixTo(L);link(i);link(i+1);
    renderLegs();saveForm();
  }).catch(function(e){
    if(L.train!==t)return;
    L.loading=false;L.info=null;L.looked="";
    L.err=e.status===404?"No train "+t+" was found. Check the number (5 digits on your ticket).":e.message;
    renderLegs();
  });
}
/* Suggest the boarding date of leg i from the arrival of leg i-1. */
function suggest(i,quiet){
  var L=legs[i],P=legs[i-1];
  if(!L||!P||!P.info||!L.info)return;
  var pf=stopOf(P,P.from),pt=stopOf(P,P.to),lf=stopOf(L,L.from);
  if(!pf||!pt||!lf||!pt.arr||!lf.dep)return;
  var arrDate=addDays(P.date,(pt.arrDay||1)-(pf.depDay||pf.arrDay||1));
  var a=hhmm(pt.arr),d=hhmm(lf.dep);
  L.date=(a!=null&&d!=null&&d<a)?addDays(arrDate,1):arrDate;
  if(!quiet)renderLegs();
}
function renderLegs(){
  /* Re-rendering replaces the inputs; put focus (and the caret) back where the user was. */
  var act=document.activeElement,fid=act&&act.id,sel=null;
  if(act&&act.tagName==="INPUT"&&act.type==="text"){try{sel=[act.selectionStart,act.selectionEnd]}catch(e){}}
  var root=$("legs");root.textContent="";
  legs.forEach(function(L,i){
    var status=L.loading?h("span",null,[h("span",{class:"spin"}),"Looking up…"])
      :L.info?h("span",{class:"found"},[h("b",{text:L.info.number+" "+L.info.name}),h("span",{class:"muted",text:" · "+runDaysText(L.info.runDays)})])
      :h("span",{class:"muted",text:i===0?"The train you board first.":"The train you change to."});
    var trainIn=h("input",{id:"tn"+i,type:"text",value:L.train,inputmode:"numeric",autocomplete:"off",enterkeyhint:"search",placeholder:"e.g. "+(i===0?"12002":"20104"),maxlength:"20","aria-describedby":"nm"+i,
      oninput:function(e){L.train=e.target.value.trim();clearTimeout(timers[i]);if(/^\d{5}$/.test(L.train))timers[i]=setTimeout(function(){lookup(i)},350)},
      onkeydown:function(e){if(e.key==="Enter"){e.preventDefault();clearTimeout(timers[i]);lookup(i)}},
      onchange:function(){clearTimeout(timers[i]);lookup(i)}});
    var opts=function(sel,boarding){
      if(!L.info)return [h("option",{value:"",text:L.loading?"Loading stations…":"Enter the train number first"})];
      return L.info.route.map(function(s){
        var t=boarding?(s.dep?"  dep "+s.dep:""):(s.arr?"  arr "+s.arr:"");
        return h("option",{value:s.code,selected:s.code===sel,text:s.name+" ("+s.code+")"+t});
      });
    };
    var from=h("select",{id:"fr"+i,disabled:!L.info,"aria-label":"Boarding station for train "+(i+1),onchange:function(e){
      L.from=e.target.value;L.auto="";
      var P=legs[i-1];if(P&&idx(P,L.from)>idx(P,P.from))P.to=L.from;
      fixTo(L);suggest(i,true);suggest(i+1,true);renderLegs();saveForm();
    }},opts(L.from,true));
    var to=h("select",{id:"to"+i,disabled:!L.info,"aria-label":"Getting-off station for train "+(i+1),onchange:function(e){
      L.to=e.target.value;
      var N=legs[i+1];if(N&&N.info&&idx(N,L.to)>=0&&idx(N,L.to)<N.info.route.length-1){N.from=L.to;N.auto="";fixTo(N)}
      suggest(i+1,true);renderLegs();saveForm();
    }},opts(L.to,false));
    var date=h("input",{type:"date",id:"dt"+i,value:L.date,min:addDays(istToday(),-1),max:addDays(istToday(),14),onchange:function(e){
      L.date=e.target.value;
      for(var k=i+1;k<legs.length;k++)suggest(k,true); /* later trains follow the first one */
      renderLegs();saveForm();
    }});
    var warn=runWarning(L);
    var autoHint=i>0&&L.auto&&L.auto===L.from?h("div",{class:"hint auto-hint",text:"Picked automatically: the station where the wait between the two trains is shortest. Change it if you plan otherwise."}):null;
    var card=h("div",{class:"card leg"+(L.info?" has-train":"")},[
      h("div",{class:"leg-head"},[h("span",{class:"badge",text:i===0?"Train 1 · you board":"Train "+(i+1)+" · you change to"}),
        legs.length>2?h("button",{class:"link",type:"button",text:"Remove","aria-label":"Remove train "+(i+1),onclick:function(){legs.splice(i,1);for(var k=1;k<legs.length;k++)link(k);renderLegs();saveForm()}}):null]),
      h("div",{class:"grid"},[
        h("div",{class:"full"},[h("label",{for:"tn"+i,text:"Train number"}),trainIn,h("div",{class:"train-name",id:"nm"+i},[status]),
          h("button",{type:"button",class:"link find-toggle","aria-expanded":L.find.open?"true":"false",
            text:L.find.open?"Hide station search":"Don't know the number? Find trains by station",onclick:function(){toggleFinder(i)}}),
          L.find.open?finderPanel(L,i):null]),
        h("div",null,[h("label",{for:"fr"+i,text:i===0?"Boarding at":"Changing at"}),from,autoHint]),
        h("div",null,[h("label",{for:"to"+i,text:"Getting off at"}),to]),
        h("div",{class:"full"},[h("label",{for:"dt"+i},["Date you board",L.date?h("span",{class:"day",text:" · "+dayLabel(L.date)}):null]),date,
          warn?h("div",{class:"warn",role:"alert",text:warn}):null]),
      ]),
      L.err?h("div",{class:"err",role:"alert",text:L.err}):null,
    ]);
    root.appendChild(card);
  });
  if(fid){var n=document.getElementById(fid);if(n&&n!==act){n.focus({preventScroll:true});if(sel&&n.setSelectionRange){try{n.setSelectionRange(sel[0],sel[1])}catch(e){}}}}
  $("addLeg").hidden=legs.length>=MAXLEGS;
  $("reset").hidden=!legs.some(function(L){return L.train});
  markStale();
}

/* ---------- find trains by station ---------- */
var stations=null,stationsP=null;
/* The whole station list (about 8,700 names, ~70 KB compressed) is fetched once, when a station box is first
   used, and searched here as you type: no request per keystroke. */
function loadStations(){
  if(stations)return Promise.resolve(stations);
  if(!stationsP)stationsP=api("/api/stations").then(function(list){
    stations=list.map(function(p,k){return {code:p[0],name:p[1],lc:p[1].toLowerCase(),k:k}});return stations;
  },function(e){stationsP=null;throw e});
  return stationsP;
}
/* Ranking: exact code, exact name, name starting with the whole word ("Bhopal Jn" before "Bhopalka"), name
   starting with it, code starting with it, a later whole word, a later word start, anywhere. Junctions and
   terminals get a nudge up; cabins, yards and goods sheds go to the bottom. Shorter names first among equals. */
var MAJOR_STN=/\b(jn|junction|central|cantt|terminus|terminal)\b/,MINOR_STN=/\b(cabin|yard|goods|panel|workshops?|siding|depot|line|bk|block)\b/;
function wordAt(lc,q,at){var e=lc.charAt(at+q.length);return e===""||e===" "||e==="."||e==="-"||e==="("}
function findStations(q){
  q=(q||"").trim().toLowerCase();
  if(!q||!stations)return [];
  var uq=q.toUpperCase(),hits=[];
  stations.forEach(function(s){
    var lc=s.lc,at=lc.indexOf(q),w=(" "+lc).indexOf(" "+q),sc;
    if(s.code===uq)sc=0;
    else if(lc===q)sc=1;
    else if(at===0)sc=wordAt(lc,q,0)?2:3;
    else if(s.code.indexOf(uq)===0)sc=4;
    else if(w>0)sc=wordAt(lc,q,w)?5:6;
    else if(at>0)sc=7;
    else return;
    if(sc>1){if(MAJOR_STN.test(lc))sc-=0.5;if(MINOR_STN.test(lc))sc+=4}
    hits.push([sc,s]);
  });
  hits.sort(function(a,b){return a[0]-b[0]||a[1].name.length-b[1].name.length||a[1].k-b[1].k});
  return hits.slice(0,8).map(function(x){return x[1]});
}
/* Accessible combobox: type, arrow keys, Enter to pick, Escape to close. */
function stationBox(o){
  var listId=o.id+"-l",items=[],act=-1;
  var input=h("input",{id:o.id,type:"text",role:"combobox","aria-autocomplete":"list","aria-expanded":"false","aria-controls":listId,
    autocomplete:"off",autocapitalize:"words",spellcheck:"false",placeholder:"Station name or code",value:o.value?o.value.name+" ("+o.value.code+")":""});
  var list=h("ul",{id:listId,role:"listbox",class:"sbox-list",hidden:true,"aria-label":o.label+" suggestions"});
  var msg=h("div",{class:"hint sbox-msg",role:"status"});
  var close=function(){list.hidden=true;input.setAttribute("aria-expanded","false");input.removeAttribute("aria-activedescendant")};
  var mark=function(){
    [].forEach.call(list.children,function(li,k){
      li.setAttribute("aria-selected",k===act?"true":"false");
      if(k===act){input.setAttribute("aria-activedescendant",li.id);li.scrollIntoView({block:"nearest"})}
    });
  };
  var pick=function(s){input.value=s.name+" ("+s.code+")";o.value=s;close();msg.textContent="";o.onPick(s)};
  var unavailable=function(){msg.textContent="Station search is unavailable right now; you can still type the train number."};
  var refresh=function(){
    /* typing also starts the download (not only focus), so autofill or scripted input still gets suggestions */
    if(!stations){msg.textContent="Loading stations…";loadStations().then(function(){if(input.value.trim()||document.activeElement===input)refresh()},unavailable);return}
    items=findStations(input.value);list.textContent="";act=items.length?0:-1;
    items.forEach(function(s,k){
      var li=h("li",{id:listId+"-"+k,role:"option",class:"sbox-opt"},[h("span",{text:s.name}),h("span",{class:"mono",text:s.code})]);
      li.addEventListener("mousedown",function(e){e.preventDefault();pick(s)});
      list.appendChild(li);
    });
    var open=items.length>0;list.hidden=!open;input.setAttribute("aria-expanded",open?"true":"false");mark();
    msg.textContent=!open&&input.value.trim().length>=2?"No station matches \u201c"+input.value.trim()+"\u201d.":"";
  };
  input.addEventListener("focus",function(){
    loadStations().then(function(){if(document.activeElement===input&&!o.value)refresh()},unavailable);
  });
  input.addEventListener("input",function(){if(o.value){o.value=null;o.onPick(null)}refresh()});
  input.addEventListener("keydown",function(e){
    if(e.key==="ArrowDown"){e.preventDefault();if(list.hidden)refresh();else if(items.length){act=(act+1)%items.length;mark()}}
    else if(e.key==="ArrowUp"&&items.length){e.preventDefault();act=(act-1+items.length)%items.length;mark()}
    else if(e.key==="Enter"){e.preventDefault();if(!list.hidden&&act>=0)pick(items[act])}
    else if(e.key==="Escape"){close()}
  });
  input.addEventListener("blur",function(){setTimeout(close,150)});
  return h("div",{class:"sbox"},[h("label",{for:o.id,text:o.label}),h("div",{class:"sbox-field"},[input,list]),msg]);
}
function toggleFinder(i){
  var L=legs[i],F=L.find;F.open=!F.open;F.err="";
  if(F.open&&!F.from&&i>0){ /* train 2 usually starts where train 1 ends */
    var P=legs[i-1],st=P&&stopOf(P,P.to);
    if(st)F.from={code:st.code,name:st.name};
  }
  renderLegs();
  if(F.open){var f=$(F.from?"ft"+i:"ff"+i);if(f)f.focus()}
}
/* When train i-1 reaches `code` (epoch ms), or null; used to flag trains that leave before you can be there. */
function arrivalAt(i,code){
  var P=legs[i-1];if(!P||!P.info)return null;
  var pf=stopOf(P,P.from),pt=stopOf(P,code);
  if(!pf||!pt||!pt.arr||idx(P,code)<=idx(P,P.from))return null;
  var d=P.date.split("-");
  return Date.UTC(+d[0],+d[1]-1,+d[2])-330*60000+((pt.arrDay||1)-(pf.depDay||1))*86400000+hhmm(pt.arr)*60000;
}
function finderPanel(L,i){
  var F=L.find;
  /* editing a station hides the old results at once (they belong to the previous stations) */
  var dropResults=function(){F.res=null;var r=$("fres"+i);if(r)r.remove()};
  var kids=[
    h("div",{class:"grid"},[
      stationBox({id:"ff"+i,label:"From",value:F.from,onPick:function(s){F.from=s;dropResults();if(s){var t=$("ft"+i);if(t&&!F.to)t.focus()}}}),
      stationBox({id:"ft"+i,label:"To",value:F.to,onPick:function(s){F.to=s;dropResults();if(s&&F.from)searchTrains(i)}}),
    ]),
    h("div",{class:"finder-bar"},[
      h("span",{class:"hint flush",text:"Direct trains on "+dayLabel(L.date)+" (change the date below)."}),
      h("button",{type:"button",class:"ghost",text:F.loading?"Searching…":"Show trains",disabled:F.loading,onclick:function(){searchTrains(i)}}),
    ]),
  ];
  if(F.err)kids.push(h("div",{class:"err",role:"alert",text:F.err}));
  var R=F.res;
  if(R&&R.date===L.date){
    var arr=arrivalAt(i,R.from.code),need=(+$("minT").value||20)*60000,prevNo=i>0&&legs[i-1].info?legs[i-1].info.number:"";
    var box=h("div",{id:"fres"+i},[h("p",{class:"hint",role:"status",text:R.trains.length?R.trains.length+" direct train"+(R.trains.length>1?"s":"")+" from "+R.from.name+" to "+R.to.name+" on "+dayLabel(R.date)+".":
      "No direct train runs from "+R.from.name+" to "+R.to.name+" on "+dayLabel(R.date)+". Try another date, or change at a bigger station on the way."})]);
    if(R.trains.length)box.appendChild(h("ul",{class:"tr-list"},R.trains.map(function(t){
      var gone=t.depMs<Date.now(),early=!gone&&arr!=null&&t.depMs<arr+need;
      return h("li",{class:"tr"+(gone||early?" gone":"")},[
        h("div",{class:"tr-main"},[
          h("b",null,[h("span",{class:"mono",text:t.number}),document.createTextNode(" "+t.name)]),
          h("span",{class:"tr-times"},[h("b",{text:t.depTime}),document.createTextNode(" → "),h("b",{text:t.arrTime}),
            t.arrDayOffset?h("span",{class:"plus-day",text:" +"+t.arrDayOffset+" day"}):null,
            document.createTextNode(" · "+dur(t.durationMin)+(t.type?" · "+t.type:"")+(gone?" · already left":"")+
              (early?" · leaves before "+prevNo+" gets you here (with your change time)":""))]),
        ]),
        h("button",{type:"button",class:"ghost",text:"Choose","aria-label":"Choose train "+t.number+" "+t.name,onclick:function(){chooseTrain(i,t,R)}}),
      ]);
    })));
    kids.push(box);
  }
  return h("div",{class:"finder",role:"group","aria-label":"Find trains by station for train "+(i+1)},kids);
}
function searchTrains(i){
  var L=legs[i],F=L.find;F.err="";
  if(!F.from||!F.to){F.err="Choose both stations from the suggestions.";renderLegs();return}
  if(F.from.code===F.to.code){F.err="From and To must be different stations.";renderLegs();return}
  var date=L.date,from=F.from,to=F.to;
  F.loading=true;F.res=null;renderLegs();
  api("/api/between/"+encodeURIComponent(from.code)+"/"+encodeURIComponent(to.code)+"/"+date).then(function(j){
    F.loading=false;F.res={from:from,to:to,date:date,trains:j.trains};renderLegs();
  }).catch(function(e){F.loading=false;F.err=e.message;renderLegs()});
}
/* R is the search the button belongs to (its stations and date), so editing the boxes afterwards cannot break it. */
function chooseTrain(i,t,R){
  var L=legs[i],F=L.find;
  L.train=t.number;L.date=R.date;L.want={from:R.from.code,to:R.to.code};
  F.open=false;F.res=null;
  lookup(i,true).then(function(){
    /* keep the day the rider searched for (linking would otherwise reset it to the earliest possible day) */
    if(L.info&&L.date!==R.date){L.date=R.date;for(var k=i+1;k<legs.length;k++)suggest(k,true);renderLegs();saveForm()}
    var n=legs[i+1];var f=n&&!n.info?$("tn"+(i+1)):$("go");if(f)f.focus();
  });
}

/* ---------- remembering the journey (this browser only) ---------- */
var FORM_KEY="fogmode.form";
function saveForm(){
  try{localStorage.setItem(FORM_KEY,JSON.stringify({minT:$("minT").value,legs:legs.map(function(L){return {train:L.train,info:L.info,from:L.from,to:L.to,date:L.date}})}))}catch(e){}
}
function restoreForm(){
  var s=null;
  try{s=JSON.parse(localStorage.getItem(FORM_KEY)||"null")}catch(e){}
  if(!s||!s.legs||s.legs.length<2||!s.legs.some(function(x){return x.train}))return false;
  if(s.minT)$("minT").value=s.minT;
  legs=s.legs.slice(0,MAXLEGS).map(function(x){
    var L=newLeg();L.train=x.train||"";L.info=x.info||null;L.from=x.from||"";L.to=x.to||"";L.date=x.date||L.date;L.looked=L.info?L.train:"";
    return L;
  });
  /* a journey whose date has passed comes back as the same trains, tomorrow */
  if(legs[0].date<istToday()){legs[0].date=addDays(istToday(),1);for(var k=1;k<legs.length;k++)suggest(k,true)}
  return true;
}
function resetForm(){
  try{localStorage.removeItem(FORM_KEY)}catch(e){}
  legs=[newLeg(),newLeg()];shownKey=null;lastRequest=null;
  $("result").textContent="";$("watchBox").hidden=true;$("formErr").textContent="";
  renderLegs();$("tn0").focus();
}
function example(){
  legs=[newLeg(),newLeg()];legs[0].train="12002";legs[1].train="20104";
  $("formErr").textContent="";renderLegs();
  lookup(0).then(function(){return lookup(1)}).then(function(){
    var A=legs[0],B=legs[1];
    if(!A.info||!B.info)return;
    /* New Delhi -> Bhopal on the Shatabdi, then on to Itarsi */
    if(idx(A,"NDLS")>=0)A.from="NDLS";
    if(idx(A,"BPL")>=0&&idx(B,"BPL")>=0){A.to="BPL";B.from="BPL";B.auto=""}
    if(idx(B,"ET")>idx(B,B.from))B.to="ET";
    suggest(1,true);renderLegs();saveForm();
    $("go").focus();
  });
}

/* ---------- is the shown forecast still for this journey? ---------- */
var shownKey=null;
function formKey(){return JSON.stringify(legs.map(function(L){return [L.info&&L.info.number,L.from,L.to,L.date]}))+"|"+$("minT").value}
function markStale(){var n=$("staleNote");if(n)n.hidden=!shownKey||shownKey===formKey()}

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
/* ---------- at a glance, sharing ---------- */
function delayChip(min,actual){
  var m=Math.round(min);
  var cls=m>=30?"late":m>=5?"slight":"ok";
  return h("span",{class:"chip "+cls,text:m>=5?(actual?"was ":"")+"+"+dur(m)+" late":(actual?"was on time":"on time")});
}
function itStop(s,verb,ref){
  return h("div",{class:"it-stop"},[
    h("span",{class:"tl2-kl",text:verb+" "+s.name}),
    h("b",{text:ref==null?fmtDT(s.schedMs):stamp(s.schedMs,ref)}), /* departures always say which day */
    h("span",{class:"it-exp"},[s.delayMin>=5?document.createTextNode("expected "+fmtTime(s.p50Ms)+" "):null,delayChip(s.delayMin,s.actual)]),
  ]);
}
function itinerary(a){
  var kids=[h("h2",{text:"Your journey at a glance"})];
  a.legs.forEach(function(L,i){
    kids.push(h("div",{class:"it-leg"},[
      h("div",{class:"it-train"},[h("span",{class:"mono",text:L.train}),document.createTextNode(" "+L.trainName),
        L.basis==="live"?h("span",{class:"tag-live",text:"running now"}):null,
        L.cancelled?h("span",{class:"chip late",text:"reported cancelled"}):null]),
      h("div",{class:"it-stops"},[itStop(L.from,"Leaves",null),h("span",{class:"it-arrow","aria-hidden":"true",text:"→"}),itStop(L.to,"Arrives",L.from.schedMs)]),
    ]));
    var c=a.connections[i];
    if(c)kids.push(h("div",{class:"it-conn c-"+c.risk.class},[h("span",{class:"it-dot","aria-hidden":"true"}),
      h("span",null,[document.createTextNode("Change at "+c.station.name+": "),h("b",{text:pct(c.risk.pMiss)+"%"}),document.createTextNode(" chance you miss it · "+CLASS_LABEL[c.risk.class])])]));
  });
  return h("div",{class:"card itinerary"},kids);
}
function summaryText(a){
  var lines=["Fog Mode forecast, "+fmtDT(a.generatedAt)+" IST"];
  a.legs.forEach(function(L){
    lines.push(L.train+" "+L.trainName+": "+L.from.name+" "+fmtDT(L.from.schedMs)+" → "+L.to.name+" "+fmtTime(L.to.schedMs)+
      (L.to.delayMin>=5?" (expected "+fmtTime(L.to.p50Ms)+", "+dur(L.to.delayMin)+" late)":" (expected on time)"));
  });
  a.connections.forEach(function(c){
    lines.push("Change at "+c.station.name+": "+pct(c.risk.pMiss)+"% chance of missing it ("+CLASS_LABEL[c.risk.class]+").");
    var r=c.recommendation;
    if(r)lines.push((r.kind==="earlier-first-leg"?"Leave earlier instead: ":"Take instead: ")+r.train+" "+r.trainName+" from "+r.boardStation.name+
      ", departs "+fmtDT(r.depSchedMs)+" ("+pct(r.pCatch)+"% chance you make the connection).");
  });
  lines.push("Estimates only; check official sources. "+location.origin+"/");
  return lines.join("\n");
}
function shareForecast(a,msg){
  var text=summaryText(a);
  var copied=function(){msg.textContent="Copied. Paste it into WhatsApp, SMS or e-mail."};
  var manual=function(){
    var t=h("textarea",{class:"share-text",readonly:true,rows:"6","aria-label":"Forecast summary to copy"});t.value=text;
    msg.textContent="";msg.appendChild(t);t.focus();t.select();
  };
  /* phones: the system share sheet; computers: the clipboard */
  if(navigator.share&&window.matchMedia("(pointer: coarse)").matches){navigator.share({title:"Fog Mode forecast",text:text}).catch(function(){});return}
  if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(copied,manual);return}
  manual();
}
function toolbar(a){
  var msg=h("div",{class:"hint share-msg",role:"status"});
  return h("div",{class:"toolbar"},[
    h("button",{type:"button",class:"ghost",text:"Share this forecast",onclick:function(){shareForecast(a,msg)}}),
    h("button",{type:"button",class:"ghost",text:"Edit journey",onclick:function(){$("journey").scrollIntoView({behavior:smooth(),block:"start"});$("tn0").focus({preventScroll:true})}}),
    msg,
  ]);
}

function renderResult(a,who){
  var root=$("result");root.textContent="";root.removeAttribute("aria-busy");
  root.appendChild(h("div",{id:"staleNote",class:"stale-note",hidden:true},[document.createTextNode("You changed the journey after this check. "),h("button",{class:"link",type:"button",text:"Check again",onclick:go})]));
  var v=verdict(a);v.tabIndex=-1;
  root.appendChild(v);
  root.appendChild(toolbar(a));
  root.appendChild(itinerary(a));
  a.connections.forEach(function(c){root.appendChild(connCard(c))});
  var foot=h("div",{class:"notes"});
  var cl=a.confidence;
  foot.appendChild(h("div",{class:"conf",text:"Confidence: "+cl+(cl==="low"?" (little recent running data for at least one train yet)":"")+". Generated "+fmtDT(a.generatedAt)+" IST."}));
  a.notes.forEach(function(n){foot.appendChild(h("div",{text:"• "+n}))});
  root.appendChild(foot);
  $("watchBox").hidden=!!who;
  shownKey=who?null:formKey();
  root.scrollIntoView({behavior:smooth(),block:"start"});
  v.focus({preventScroll:true}); /* screen readers start at the verdict */
}

function collect(){
  var out=[];
  for(var i=0;i<legs.length;i++){
    var L=legs[i];
    if(L.loading){throw new Error("Still looking up train "+(i+1)+"; try again in a moment.")}
    if(!L.info){throw new Error(L.train?"Train "+(i+1)+" ("+L.train+") was not found; check the number.":"Enter the number of train "+(i+1)+".")}
    if(!L.date){throw new Error("Pick the boarding date for train "+(i+1)+".")}
    if(i>0&&legs[i-1].to!==L.from){throw new Error("Train "+i+" must end where train "+(i+1)+" starts: pick the same station for both.")}
    out.push({train:L.info.number,from:L.from,to:L.to,date:L.date});
  }
  return out;
}
function go(){
  $("formErr").textContent="";
  var legsReq;
  try{legsReq=collect()}catch(e){$("formErr").textContent=e.message;var f=legs.findIndex(function(L){return !L.info});if(f>=0)$("tn"+f).focus();return}
  var min=+$("minT").value;
  lastRequest={legs:legsReq,minTransferMin:min};
  saveForm();
  var btn=$("go");btn.disabled=true;btn.textContent="Checking…";
  var res=$("result");res.textContent="";res.setAttribute("aria-busy","true");
  res.appendChild(h("div",{class:"card loading"},[h("span",{class:"spin"}),"Reading today's running status, delay history and the fog forecast… this takes a few seconds."]));
  api("/api/advice",{method:"POST",body:lastRequest}).then(function(a){renderResult(a)}).catch(function(e){
    res.textContent="";res.removeAttribute("aria-busy");$("formErr").textContent=e.message;
  }).then(function(){btn.disabled=false;btn.textContent="Check my connections"});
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
if(!restoreForm())legs=[newLeg(),newLeg()];
renderLegs();renderMine();loadHealth();
$("addLeg").addEventListener("click",function(){
  if(legs.length<MAXLEGS){legs.push(newLeg(legs[legs.length-1]));renderLegs();$("tn"+(legs.length-1)).focus()}
});
$("go").addEventListener("click",go);
$("watch").addEventListener("click",watch);
$("email").addEventListener("keydown",function(e){if(e.key==="Enter"){e.preventDefault();watch()}});
$("example").addEventListener("click",example);
$("reset").addEventListener("click",resetForm);
$("minT").addEventListener("change",function(){saveForm();markStale()});
})();
