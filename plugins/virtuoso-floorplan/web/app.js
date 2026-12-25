"use strict";
(() => {
  const F=Floorplan, data=FLOORPLAN_DATA, base=INITIAL_FLOORPLAN, review=REVIEWED_PLACEMENT;
  const P=PhysicalLayout, seed=PlacementReview.revisedSeed(base,review);
  const logical=SharedFloorplan.create(data,seed);
  const model=P.create(data,logical), {root,all}=model;
  const rawPhys=globalThis.PHYSICAL_PLAN || globalThis.GEMINI_PHYSICAL_PLAN || null;
  const physicalPlan=rawPhys && rawPhys.revision===data.revision && rawPhys.masters && Object.keys(rawPhys.masters).length ? rawPhys : null;
  if(physicalPlan && !model.restore(physicalPlan.masters))throw Error("Invalid saved physical plan");
  let routingPlan=(() => {
    const raw=globalThis.ROUTING_PLAN || globalThis.GEMINI_ROUTING_PLAN || null;
    if(raw && (!raw.revision || raw.revision===data.revision)) return raw;
    return {revision:data.revision,edition:"empty",masters:{}};
  })();
  let showRouting=false;
  const hiddenLayers=new Set();
  const DEFAULT_METALS={
    M1:{color:"#60a5fa",label:"M1"},
    M2:{color:"#f87171",label:"M2"},
    M3:{color:"#c084fc",label:"M3"},
    M4:{color:"#fbbf24",label:"M4"},
    M5:{color:"#f472b6",label:"M5"},
    M6:{color:"#34d399",label:"M6"},
    M7:{color:"#38bdf8",label:"M7"},
    M8:{color:"#fb923c",label:"M8"},
    M9:{color:"#a3e635",label:"M9"},
    M10:{color:"#e879f9",label:"M10"}
  };
  const GR_STYLES={
    GUARD_NW:{fill:"#2dd4bf",stroke:"#14b8a6",label:"N+ GuardRing"},
    GUARD_NWELL:{fill:"#2dd4bf",stroke:"#14b8a6",label:"N-Well GuardRing"},
    GUARD_ISO:{fill:"#f472b6",stroke:"#ec4899",label:"Iso GuardRing"},
    GUARD_PSUB:{fill:"#4ade80",stroke:"#22c55e",label:"P+ GuardRing"}
  };
  function metalStyle(name) {
    const custom=routingPlan?.layerStack?.[name];
    if(custom)return {color:custom.color||"#94a3b8",label:custom.label||name};
    return DEFAULT_METALS[name] || {color:"#94a3b8",label:name};
  }
  // Published wire arrays are replaced on reload. Keep painter order within
  // each layer and skip whole offscreen runs before creating SVG nodes.
  const routingCache=new WeakMap();
  function routingIndex(rt) {
    const wires=rt.wires||[];
    const cached=routingCache.get(wires);
    if(cached && cached.plan===routingPlan)return cached;
    const layers=new Map();
    for(let i=0;i<wires.length;i++) {
      const seg=wires[i],layer=seg[0],x=seg[2],y=seg[3],u=seg[4],v=seg[5],width=seg[6];
      if(!layers.has(layer))layers.set(layer,[]);
      const runs=layers.get(layer);
      let run=runs[runs.length-1];
      if(!run || run.items.length===128) {
        run={items:[],left:Infinity,right:-Infinity,top:Infinity,bottom:-Infinity};
        runs.push(run);
      }
      run.items.push(i);
      run.left=Math.min(run.left,Math.min(x,u)-width/2);
      run.right=Math.max(run.right,Math.max(x,u)+width/2);
      run.top=Math.min(run.top,Math.min(y,v)-width/2);
      run.bottom=Math.max(run.bottom,Math.max(y,v)+width/2);
    }
    const preferred=routingPlan?.layerOrder || Object.keys(DEFAULT_METALS);
    const order=[...new Set([...preferred,...layers.keys()])].filter(k=>layers.has(k));
    const index={layers,order,plan:routingPlan};
    routingCache.set(wires,index);
    return index;
  }
  const activeLayerOrder=rt=>routingIndex(rt).order;
  const currentRouting=()=>routingPlan?.masters?.[current.master] || null;
  function expandBusExpr(expr) {
    const out=[];
    for(const raw of String(expr||"").split(",")) {
      const tok=raw.trim();
      if(!tok)continue;
      const m=tok.match(/^(.+)<(\d+):(\d+)>$/);
      if(m) {
        const baseName=m[1], a=+m[2], b=+m[3], step=a<=b?1:-1;
        for(let i=a;step>0?i<=b:i>=b;i+=step)out.push(baseName+"<"+i+">");
      } else out.push(tok);
    }
    return out;
  }
  function traceNetByName(netName) {
    if(!netName)return;
    if(tracedNet?.name===netName) {tracedNet=null;message="";tree();details();draw();return;}
    const pins={};
    for(const child of current.children) {
      const own=P.owner(child);
      for(const [pin,net] of Object.entries(child.spec.nets||{})) {
        if(net!==netName && !expandBusExpr(net).includes(netName))continue;
        if(!pins[own])pins[own]=[];
        if(!pins[own].includes(pin))pins[own].push(pin);
      }
    }
    chosen.clear();selected=current;tracedNet={name:netName,pins};lastClick=null;
    message="正在高亮网络 "+netName+"（再次点击或点空白处取消）";
    tree();details();draw();
  }
  function toggleLayerFilter(key) {
    if(hiddenLayers.has(key))hiddenLayers.delete(key);
    else hiddenLayers.add(key);
    draw();
  }
  function updateRoutingUI() {
    const btn=$("toggleRouting"), leg=$("routingLegend"), rt=currentRouting();
    if(btn) {
      btn.setAttribute("aria-pressed",String(showRouting));
      btn.textContent=showRouting?"隐藏连线":"显示连线";
    }
    if(!leg)return;
    if(!showRouting || !rt) {leg.hidden=true;return;}
    leg.hidden=false;
    leg.replaceChildren();
    const pills=[];
    if(rt.guardRings?.length)pills.push(["GUARD","#2dd4bf","GuardRing"]);
    for(const lyr of activeLayerOrder(rt)) {
      const st=metalStyle(lyr);
      pills.push([lyr,st.color,st.label]);
    }
    if(rt.vias?.length)pills.push(["VIA","#ffffff","Via"]);
    if(rt.ports?.length)pills.push(["PORT","#74fff2","Port"]);
    for(const [layerKey,col,lbl] of pills) {
      const b=html("button","rl-item");
      b.type="button";
      b.dataset.layerFilter=layerKey;
      const visible=!hiddenLayers.has(layerKey);
      b.setAttribute("aria-pressed",String(visible));
      b.title=(visible?"点击隐藏 ":"点击显示 ")+lbl;
      const sw=html("i","rl-sw");
      sw.style.background=col;
      b.append(sw,lbl);
      b.onclick=ev=>{ev.stopPropagation();toggleLayerFilter(layerKey);};
      leg.append(b);
    }
    const grCnt=rt.summary?.guardRings ?? (rt.guardRings?.length || 0);
    const wireCnt=rt.summary?.wires ?? (rt.wires?.length || 0);
    const viaCnt=rt.summary?.vias ?? (rt.vias?.length || 0);
    const shorts=rt.summary?.shorts ?? 0;
    const ties=rt.summary?.bodyViaGuardRing;
    const parts=[grCnt+" 圈 GuardRing"];
    if(Number.isFinite(ties) && ties>0)parts.push(ties+" "+(rt.summary?.tieLabel || "体端直连"));
    parts.push(wireCnt+" 线 / "+viaCnt+" 过孔");
    parts.push(shorts+" 短路");
    leg.append(html("span","rl-meta",parts.join(" · ")));
  }
  function paintGuardRings(rt) {
    if(hiddenLayers.has("GUARD") || !rt.guardRings?.length)return;
    const g=el("g",{"data-routing-layer":"guard-rings"},svg);
    const activeNet=tracedNet?.name || null;
    for(const gr of rt.guardRings) {
      if(!gr || !Array.isArray(gr.outer) || !Array.isArray(gr.inner))continue;
      const st=GR_STYLES[gr.type] || GR_STYLES.GUARD_PSUB;
      const [ox0,oy0,ox1,oy1]=gr.outer, [ix0,iy0,ix1,iy1]=gr.inner;
      const [sox0,soy0]=screen(ox0,oy0), [sox1,soy1]=screen(ox1,oy1);
      const [six0,siy0]=screen(ix0,iy0), [six1,siy1]=screen(ix1,iy1);
      if(sox1<0 || soy1<0 || sox0>svg.clientWidth || soy0>svg.clientHeight)continue;
      const hit=activeNet===gr.net, dim=activeNet && !hit;
      const rg=el("g",{"data-route-net":gr.net,"data-guard-ring":gr.id},g);
      el("title",{},rg,gr.id+" · "+st.label+" · 网络="+gr.net+(gr.bodyTies?" · "+gr.bodyTies+" 体端直连":""));
      const d="M "+sox0+" "+soy0+" H "+sox1+" V "+soy1+" H "+sox0+" Z M "+six0+" "+siy0+" H "+six1+" V "+siy1+" H "+six0+" Z";
      el("path",{d,"fill-rule":"evenodd",fill:st.fill,"fill-opacity":dim?0.10:hit?0.68:0.34,
        stroke:hit?"#ffffff":st.stroke,"stroke-width":hit?2.2:1.0,"stroke-opacity":dim?0.18:0.86},rg);
      if((cam.s>=4.2 || hit) && gr.ties?.length) {
        const tg=el("g",{"pointer-events":"none"},rg);
        for(const [bx,by,tx,ty] of gr.ties) {
          const [sx0,sy0]=screen(bx,by), [sx1,sy1]=screen(tx,ty);
          el("line",{x1:sx0,y1:sy0,x2:sx1,y2:sy1,stroke:st.fill,"stroke-opacity":dim?0.10:0.48,"stroke-width":Math.max(0.8,0.12*cam.s),"stroke-dasharray":"2 2"},tg);
          el("circle",{cx:sx0,cy:sy0,r:Math.max(1.2,0.16*cam.s),fill:st.fill,"fill-opacity":dim?0.15:0.78},tg);
        }
      }
      const boxW=sox1-sox0;
      if((hit && boxW>32) || (boxW>160 && cam.s>=1.5) || (boxW>84 && cam.s>=3.8)) {
        el("text",{x:sox0+4,y:soy0-4,fill:st.fill,"fill-opacity":dim?0.20:0.92,"font-size":Math.min(11,Math.max(9,cam.s*1.8)),
          "font-weight":600,"paint-order":"stroke",stroke:"#0f1c24","stroke-width":2.5,"pointer-events":"none"},rg,gr.id+" ("+gr.net+")");
      }
    }
  }
  function paintRoutingOverlay(rt) {
    const activeNet=tracedNet?.name || null;
    const wg=el("g",{"data-routing-layer":"metals"},svg);
    const layerOrder=activeLayerOrder(rt);
    const byLayer=routingIndex(rt).layers;
    const vw=svg.clientWidth,vh=svg.clientHeight;
    // Retain SVG ordering across frames. A redraw detaches the old group.
    let deadline;
    function* paintRuns() {
      for(const lyr of layerOrder) {
        if(hiddenLayers.has(lyr))continue;
        const col=metalStyle(lyr).color;
        const baseOp=lyr==="M5"||lyr==="M6"?0.68:lyr==="M4"?0.78:0.84;
        const lg=el("g",{"data-metal":lyr,fill:col,"fill-opacity":activeNet ? .10:baseOp,stroke:"none"},wg);
        const list=byLayer.get(lyr).filter(run=>
          (run.right-cam.cx)*cam.s+vw/2>=-1.2 && (run.left-cam.cx)*cam.s<=vw/2 &&
          (run.bottom-cam.cy)*cam.s+vh/2>=-1.2 && (run.top-cam.cy)*cam.s<=vh/2);
        for(let pass=0;pass<2;pass++) {
          if(pass===1 && !activeNet)break;
          for(const run of list) {
            if(performance.now()>=deadline)yield;
            for(const index of run.items) {
              const seg=rt.wires[index];
              const [,net,x0,y0,x1,y1,width]=seg;
              const isHit=activeNet===net;
              if(activeNet && ((pass===0 && isHit) || (pass===1 && !isHit)))continue;
              const hw=width*0.5;
              const rx0=Math.min(x0,x1)-hw, ry0=Math.min(y0,y1)-hw;
              const rw=Math.abs(x1-x0)+width, rh=Math.abs(y1-y0)+width;
              const sx=(rx0-cam.cx)*cam.s+vw/2, sy=(ry0-cam.cy)*cam.s+vh/2;
              const sw=Math.max(1.2,rw*cam.s), sh=Math.max(1.2,rh*cam.s);
              if(sx+sw<0 || sy+sh<0 || sx>vw || sy>vh)continue;
              const r=document.createElementNS("http://www.w3.org/2000/svg","rect");
              r.setAttribute("x",sx);
              r.setAttribute("y",sy);
              r.setAttribute("width",sw);
              r.setAttribute("height",sh);
              r.setAttribute("data-route-net",net);
              r.setAttribute("data-wire-layer",lyr);
              if(isHit) {
                r.setAttribute("fill","#fff3a1");
                r.setAttribute("fill-opacity",.98);
                r.setAttribute("stroke",col);
                r.setAttribute("stroke-width",1.2);
              }
              r.wireSegment=seg;
              r.wireIndex=index;
              lg.append(r);
            }
          }
        }
      }
    }
    const runs=paintRuns();
    function paintFrame() {
      if(!wg.isConnected)return;
      deadline=performance.now()+6;
      if(!runs.next().done)requestAnimationFrame(paintFrame);
      else wg.dataset.complete="1";
    }
    paintFrame();
    if(!hiddenLayers.has("VIA") && (cam.s>=1.8 || activeNet) && rt.vias?.length) {
      const vg=el("g",{"data-routing-layer":"vias","pointer-events":"none"},svg);
      for(const v of rt.vias) {
        const [vtype,net,vx,vy,vszRaw]=v;
        const vsz=Number.isFinite(vszRaw)?vszRaw:(vtype==="VIA56"?0.36:0.26);
        const isHit=activeNet===net;
        if(activeNet && !isHit && cam.s<2.8)continue;
        const sx=(vx-cam.cx)*cam.s+vw/2,sy=(vy-cam.cy)*cam.s+vh/2;
        if(sx<-4 || sy<-4 || sx>vw+4 || sy>vh+4)continue;
        const s=Math.max(2.0,vsz*cam.s);
        el("rect",{x:sx-s/2,y:sy-s/2,width:s,height:s,fill:isHit?"#fff8b8":"#ffffff",
          "fill-opacity":activeNet?(isHit?0.98:0.14):0.88,stroke:"#0f172a","stroke-width":0.5},vg);
      }
    }
    if(!hiddenLayers.has("PORT") && rt.ports?.length && cam.s>=0.9) {
      const pg=el("g",{"data-routing-layer":"ports"},svg);
      const b=bounds(), midX=b.x+b.w/2, midY=b.y+b.h/2;
      const placed=[];
      const overlaps=(box)=>placed.some(p=>box[0]<p[2] && box[2]>p[0] && box[1]<p[3] && box[3]>p[1]);
      const orderedPorts=[...rt.ports].sort((a,c)=>a.y-c.y || a.x-c.x);
      for(const p of orderedPorts) {
        const sx=(p.x-cam.cx)*cam.s+vw/2,sy=(p.y-cam.cy)*cam.s+vh/2;
        if(sx<-20 || sy<-20 || sx>vw+20 || sy>vh+20)continue;
        const isHit=activeNet===p.net, dim=activeNet && !isHit;
        const g=el("g",{"data-route-net":p.net,"data-port":p.name},pg);
        el("title",{},g,"Port "+p.name+" ("+p.layer+") · net="+p.net);
        el("circle",{cx:sx,cy:sy,r:isHit?4.5:2.8,fill:isHit?"#fff3a1":"#74fff2","fill-opacity":dim?0.18:0.95,stroke:"#0f1c24","stroke-width":0.9},g);
        if(cam.s>=1.3 || isHit) {
          const isTop=p.y<midY;
          const isLeft=p.x<=midX;
          const tw=Math.max(18,p.name.length*6.4+6), th=12;
          const dirY=isTop?-1:1;
          const cands=[
            [isLeft?sx-4:sx+4, sy+dirY*10, isLeft?"end":"start"],
            [isLeft?sx+4:sx-4, sy+dirY*10, isLeft?"start":"end"],
            [sx, sy+dirY*22, "middle"],
            [isLeft?sx-6:sx+6, sy+dirY*22, isLeft?"end":"start"],
            [sx, sy+dirY*34, "middle"],
            [isLeft?sx-8:sx+8, sy+dirY*34, isLeft?"end":"start"]
          ];
          let chosenPos=cands[0];
          for(const cand of cands) {
            const [lx,ly,anc]=cand;
            const bx0=anc==="end"?lx-tw:anc==="middle"?lx-tw/2:lx;
            const box=[bx0-2,ly-th+2,bx0+tw+2,ly+3];
            if(!overlaps(box)){chosenPos=cand;placed.push(box);break;}
          }
          const [lx,ly,anc]=chosenPos;
          if(Math.hypot(lx-sx,ly-sy)>14) {
            el("line",{x1:sx,y1:sy,x2:lx,y2:ly+(isTop?2:-8),stroke:"#74fff2","stroke-opacity":dim?0.12:0.45,"stroke-width":0.8,"pointer-events":"none"},g);
          }
          el("text",{x:lx,y:ly,"text-anchor":anc,fill:isHit?"#fff3a1":"#d9f7f2","fill-opacity":dim?0.2:0.95,
            "font-size":10,"font-weight":600,"paint-order":"stroke",stroke:"#0f1c24","stroke-width":2.5},g,p.name);
        }
      }
    }
  }
  const $=id=>document.getElementById(id), svg=$("svg");
  document.title=root.id+" · Virtuoso Floorplan";
  $("project").append(data.top.split("/")[0]+" ",html("span","","/")," "+root.id);
  const fmt=(v,n=1)=>Number(v).toLocaleString("en-US",{maximumFractionDigits:n});
  const dims=(w,h)=>fmt(w,2)+" × "+fmt(h,2)+" µm";
  const areaText=a=>a>=1e6 ? fmt(a/1e6,3)+" mm²" : fmt(a,1)+" µm²";
  const theme=n=>F.kinds[n.kind];
  function planFingerprint(plan) {
    if(!plan || !plan.masters || !Object.keys(plan.masters).length) return "";
    if(typeof plan.planHash==="string" && plan.planHash.trim()) return plan.planHash.trim();
    let h=2166136261>>>0;
    for(const m of Object.keys(plan.masters).sort()) {
      const slots=plan.masters[m] || {};
      const chunk=m+"="+Object.keys(slots).sort().map(id=>id+":"+(slots[id]||[]).join(",")).join(";");
      for(let i=0;i<chunk.length;i++){h^=chunk.charCodeAt(i);h=Math.imul(h,16777619)>>>0;}
    }
    return h.toString(16).padStart(8,"0");
  }
  const editionTag=physicalPlan?.edition || review.edition || "1";
  const planHashTag=planFingerprint(physicalPlan);
  const key="virtuoso-floorplan:layout:"+data.revision+(physicalPlan?":"+editionTag+(planHashTag?":"+planHashTag:""):"");
  const expanded=new Set([root.path]);
  let current=root, selected=root, cam=null, drag=null, history=[], message="";
  const guidance=$("guidance"), drafts=new Map();
  const draftKey=path=>"virtuoso-floorplan:guidance:"+data.revision+":"+path;
  function readDraft(path) {
    if(!drafts.has(path)) {
      let value="";
      try {value=sessionStorage.getItem(draftKey(path)) || "";} catch {}
      drafts.set(path,value);
    }
    return drafts.get(path);
  }
  function writeDraft(path,value) {
    drafts.set(path,value);
    try {
      if(value)sessionStorage.setItem(draftKey(path),value);
      else sessionStorage.removeItem(draftKey(path));
    } catch { /* The draft remains available in this tab. */ }
  }
  guidance.value=readDraft(current.path);
  guidance.oninput=()=>writeDraft(current.path,guidance.value);
  function finishGuidance(snap) {
    if(!snap.userGuidance || readDraft(snap.layer)!==snap.userGuidance)return;
    writeDraft(snap.layer,"");
    if(current.path===snap.layer)guidance.value="";
  }
  const deviceRole=n=>PlacementReview.classifyDummy(n.kind,n.spec.deviceNets || n.spec.nets);
  const roleText=r=>r.label+" · "+r.reason;
  const chosen=new Set();
  let tracedNet=null;
  if(!physicalPlan && base.physical && !model.restore(base.physical))throw Error("Invalid initial placement");
  const positionNodes=[...all.values()].filter(n=>n.parent && !n.parent.hard);
  const opening=new Map(positionNodes.map(n=>[n.path,[n.x,n.y,n.w,n.h]]));
  const positionState=model.state, applyState=model.restore;
  const reports=new WeakMap();
  function report(layer) {
    let cached=reports.get(layer);
    if(cached?.generation!==model.generation) {
      const leaves=P.leaves(layer);
      cached={...P.overlapReport(layer,leaves),leaves,generation:model.generation};
      reports.set(layer,cached);
    }
    return cached;
  }
  function collisionGeometry(layer) {
    return report(layer).leaves.filter(b=>b.branch!==b.node).map(b=>[b.branch.id,b.node.path,b.x,b.y,b.w,b.h]);
  }
  try {
    const saved=localStorage.getItem(key);
    if(saved && applyState(JSON.parse(saved)))$("saved").textContent="已恢复本机草图";
  } catch { $("saved").textContent="当前会话草图"; }
  function save() {
    try { localStorage.setItem(key,JSON.stringify(positionState())); $("saved").textContent="已保存到本机"; }
    catch { $("saved").textContent="当前会话草图 · 存储不可用"; }
  }
  function remember(state) {
    history.push(state); if(history.length>25) history.shift();
    $("undo").disabled=false; save();
  }
  function html(tag,cls,txt) {
    const e=document.createElement(tag);
    if(cls) e.className=cls;
    if(txt!==undefined) e.textContent=txt;
    return e;
  }
  function el(tag,attrs,parent,text) {
    const node=document.createElementNS("http://www.w3.org/2000/svg",tag);
    for(const [k,v] of Object.entries(attrs)) node.setAttribute(k,v);
    if(text!==undefined) node.textContent=text;
    parent.append(node);return node;
  }
  function chain(n) {const a=[];for(let p=n;p;p=p.parent)a.unshift(p);return a;}
  function go(n) {
    tracedNet=null;
    current=n.children.length ? n : n.parent || n; selected=n; message="";
    guidance.value=readDraft(current.path);
    chosen.clear();
    if(n!==current && n.w && n.h)chosen.add(n);
    chain(current).forEach(p=>expanded.add(p.path));
    cam=null; render();
    const active=$("tree").querySelector(".active");
    if(active && !$("find").value) active.scrollIntoView({block:"nearest"});
  }
  function tree() {
    const tree=$("tree"), frag=document.createDocumentFragment();
    const query=$("find").value.toLowerCase().trim();
    function row(n,level,searching=false) {
      const r=html("div","branch"+(n===selected || chosen.has(n)?" active":""));
      if(n.parent===current && tracedNet && Object.hasOwn(tracedNet.pins,P.owner(n)))r.classList.add("net-member");
      r.style.setProperty("--level",Math.min(level,9)); r.style.setProperty("--swatch",theme(n)[1]);
      const toggle=html("button","twist",n.children.length?(expanded.has(n.path)?"▾":"▸"):"");
      toggle.disabled=!n.children.length || searching;
      toggle.setAttribute("aria-label","展开或折叠 "+n.path);
      toggle.onclick=()=>{if(expanded.has(n.path)) expanded.delete(n.path);else expanded.add(n.path);treeRender();};
      const button=html("button","node");button.title=n.path+" · "+n.master;
      const role=deviceRole(n);
      if(role)button.title+=" · "+roleText(role);
      const ns=html("span","names");ns.append(html("span","mainname",n.parent?n.id+"  "+F.short(n.master):n.id));
      if(searching) ns.append(html("span","subname",n.path));
      button.append(html("span","swatch"),ns);
      button.onclick=ev=>{
        if(searching)$("find").value="";
        if(ev.ctrlKey && n.parent && n.w && n.h) {
          if(n.parent!==current)go(n.parent);
          toggleSelection(n);tree();details();draw();
        } else go(n);
      };
      r.append(toggle,button);frag.append(r);
    }
    if(query) {
      const matches=[...all.values()].filter(n=>(n.path+" "+n.master).toLowerCase().includes(query));
      matches.slice(0,120).forEach(n=>row(n,0,true));
      if(!matches.length || matches.length>120) frag.append(html("p","tree-note",matches.length?"显示前 120 个匹配实例，请细化搜索":"没有匹配实例"));
    } else {
      function walk(n,level) {
        row(n,level);
        if(!expanded.has(n.path))return;
        const groups=new Map();
        for(const child of n.children) {
          const id=P.owner(child);
          if(!groups.has(id))groups.set(id,[]);
          groups.get(id).push(child);
        }
        for(const id of [...groups.keys()].sort((a,b)=>a.localeCompare(b,"en",{numeric:true}))) {
          const members=groups.get(id);
          if(members.length===1){walk(members[0],level+1);continue;}
          const path=n.path+"/"+id, r=html("div","branch"+(members.some(c=>chosen.has(c))?" active":""));
          r.style.setProperty("--level",Math.min(level+1,9));
          const toggle=html("button","twist",expanded.has(path)?"▾":"▸");
          toggle.setAttribute("aria-label","展开或折叠 "+path);
          toggle.onclick=()=>{if(expanded.has(path))expanded.delete(path);else expanded.add(path);treeRender();};
          const unitLbl=P.isMos(members[0])?" 个单指":" 个单元";
          const select=html("button","node",id+" · "+members.length+unitLbl);
          select.title=path;select.onclick=ev=>{if(current!==n)go(n);selectMembers(members,ev.ctrlKey);};
          r.append(toggle,select);frag.append(r);
          if(expanded.has(path))members.forEach(c=>row(c,level+2));
        }
      }
      walk(root,0);
    }
    tree.replaceChildren(frag);
  }
  const treeRender=tree;
  function poseName(n) {
    return (n.orientation>=4?"左右镜像 · ":"")+"顺转 "+(n.orientation%4*90)+"°";
  }
  function details() {
    const n=selected, cell=F.short(n.master);
    $("inspectName").textContent=n.parent?n.id+" · "+cell:cell;
    $("inspectLib").textContent=n.master.split("/")[0];
    const facts=$("facts");facts.replaceChildren();
    const attr=s=>facts.append(html("p","",s));
    const editable=chosen.size>0 && !current.hard;
    for(const id of ["rotate","flipX","flipY"])$(id).disabled=!editable;
    $("inspectType").textContent=tracedNet?"网络检查":"实例检查";
    if(tracedNet) {
      const entries=Object.entries(tracedNet.pins).sort(([a],[b])=>a.localeCompare(b,"en",{numeric:true}));
      $("inspectName").textContent=tracedNet.name;
      $("inspectLib").textContent=current.path;
      attr(entries.length+" 个相连实例");
      const pins=html("div","net-pins");
      for(const [id,ports] of entries) {
        const button=html("button","",id+" · "+ports.join(" / "));
        button.onclick=()=>{selectMembers(current.children.filter(n=>P.owner(n)===id),false);schematic.locate();};
        pins.append(button);
      }
      facts.append(pins);$("enter").hidden=true;return;
    }
    if(chosen.size>1) {
      $("inspectName").textContent="已选择 "+chosen.size+" 个实例";
      $("inspectLib").textContent=current.path;
      attr([...chosen].map(v=>v.id).join(" · "));
      const roles=new Set([...chosen].map(v=>{const role=deviceRole(v);return role && roleText(role);}));
      if(roles.size===1 && !roles.has(null))attr([...roles][0]);
      if([...chosen].every(v=>v.spec.owner && P.isMos(v))) {
        const axes=new Set([...chosen].map(v=>P.channelAxes(v).widthAxis));
        attr(axes.size===1?axisText(n):"选区内同时含有横栅与竖栅单指");
      }
      attr("以选区外框中心作整体变换");
      $("enter").hidden=true;return;
    }
    attr(theme(n)[0]+" · "+(n.hard?"实测标准单元外框":n.children.length?"子块规划包络":n.kind==="probe"?"零面积":"器件估算")+" · "+dims(n.w,n.h));
    if(n.parent)attr("当前朝向 · "+poseName(n));
    const role=deviceRole(n);
    if(role)attr(roleText(role));
    if(n.spec.note) attr(n.spec.note);
    if(n.spec.owner && P.isMos(n))attr(axisText(n));
    if(n.def?.layout) {
      const [w,h,source]=n.def.layout;
      attr("已有 layout · "+source+" · "+dims(w,h)+(n.hard?"":"（尺寸参考）"));
    } else if(n.children.length) attr(n.children.length+" 个直接实例 · "+(n.def?.pins.length||0)+" 个原理图端口");
    const pins=Object.entries(n.spec.nets||{});
    if(pins.length && !n.children.length) attr(pins.slice(0,6).map(([pin,net])=>pin+"="+net).join("  ·  "));
    $("enter").hidden=n===current || !n.children.length;
    $("enter").onclick=()=>go(n);
  }
  function axisText(n) {
    const {widthAxis,lengthAxis}=P.channelAxes(n);
    const direction={x:"横向",y:"纵向"};
    return "当前层 · W "+direction[widthAxis]+"（沿栅指） · L "+direction[lengthAxis]+"（沿源漏）";
  }
  function info() {
    const n=current;
    $("cellName").textContent=F.short(n.master);$("cellName").title=n.master;
    $("sizeLabel").textContent=n.hard?"标准单元实测外框":"规划外框";
    const local=model.localBox(n);
    $("size").textContent=dims(local.w,local.h);$("area").textContent=areaText(local.w*local.h);
    $("count").textContent=n.children.length;
    requestStatus();
    const count=model.uses(n).length;
    $("drawingTitle").textContent=n.hard?"标准单元内部 · 原理图位置示意":
      count>1?"共享模块布局 · "+count+" 处调用":"布局画布";
    const crumb=$("crumb");crumb.replaceChildren();
    chain(n).forEach((p,i)=>{if(i) crumb.append(html("span","","/"));const b=html("button","",p.id);b.onclick=()=>go(p);crumb.append(b);});
    details();
  }
  function bounds() {
    if(current.hard) return F.bbox(current.children);
    return model.localBox(current);
  }
  function fit() {
    let b=bounds();
    const rt=showRouting ? currentRouting() : null;
    if(rt) {
      let x0=b.x, y0=b.y, x1=b.x+b.w, y1=b.y+b.h;
      for(const gr of rt.guardRings||[]) {
        if(!Array.isArray(gr?.outer))continue;
        x0=Math.min(x0,gr.outer[0]); y0=Math.min(y0,gr.outer[1]);
        x1=Math.max(x1,gr.outer[2]); y1=Math.max(y1,gr.outer[3]);
      }
      for(const p of rt.ports||[]) {
        if(!Number.isFinite(p?.x) || !Number.isFinite(p?.y))continue;
        x0=Math.min(x0,p.x-0.6); y0=Math.min(y0,p.y-0.6);
        x1=Math.max(x1,p.x+0.6); y1=Math.max(y1,p.y+0.6);
      }
      b={x:x0,y:y0,w:x1-x0,h:y1-y0};
    }
    const w=svg.clientWidth||640,h=svg.clientHeight||360;
    const scale=Math.min((w-Math.min(86,w*.16))/Math.max(1,b.w),(h-Math.min(66,h*.20))/Math.max(1,b.h));
    cam={s:Math.max(.0001,scale),cx:b.x+b.w/2,cy:b.y+b.h/2};
  }
  function locateLayout() {
    if(!chosen.size)return;
    const b=F.bbox([...chosen]),w=svg.clientWidth||640,h=svg.clientHeight||360;
    cam={s:Math.min(800,w/(Math.max(1,b.w)*1.8),h/(Math.max(1,b.h)*1.8)),cx:b.x+b.w/2,cy:b.y+b.h/2};
    draw();
  }
  $("layoutLocate").onclick=locateLayout;
  function screen(x,y) {return [(x-cam.cx)*cam.s+svg.clientWidth/2,(y-cam.cy)*cam.s+svg.clientHeight/2];}
  function point(evt) {const r=svg.getBoundingClientRect();return [evt.clientX-r.left,evt.clientY-r.top];}
  function zoom(factor,center) {
    if(!cam) fit();
    const before=cam.s, next=Math.max(.006,Math.min(800,cam.s*factor));
    const [dx,dy]=center||[svg.clientWidth/2,svg.clientHeight/2];
    cam.cx+=(dx-svg.clientWidth/2)*(1/before-1/next);cam.cy+=(dy-svg.clientHeight/2)*(1/before-1/next);
    cam.s=next;draw();
  }
  function displayName(n) {
    return n.children.length?F.short(n.master):n.id;
  }
  function paintBlock(n,hit) {
    const [x,y]=screen(n.x,n.y), w=n.w*cam.s,h=n.h*cam.s;
    if(w<=0 || h<=0 || x+w<0 || y+h<0 || x>svg.clientWidth || y>svg.clientHeight)return;
    const linked=tracedNet && Object.hasOwn(tracedNet.pins,P.owner(n));
    const pair=current.def?.matchPairs?.find(ids=>ids.includes(P.owner(n)));
    const side=pair?.indexOf(P.owner(n));
    const color=hit?"#ff596d":linked?"#ffd477":pair?(side===0?"#78d8d1":"#dfb0e9"):theme(n)[1],active=chosen.has(n) || selected===n;
    const g=el("g",{"data-block":n.path,"data-owner":P.owner(n),"data-selected":String(active),"aria-label":n.id+" "+F.short(n.master)},svg);
    const role=deviceRole(n);
    if(role)g.setAttribute("data-device-role",role.status);
    if(hit)g.setAttribute("data-overlap","true");
    if(linked)g.setAttribute("data-connected","true");
    el("title",{},g,n.id+" · "+F.short(n.master)+" · "+dims(n.w,n.h)+(role?" · "+roleText(role):"")+(hit?" · 与同层实例重叠":""));
    el("rect",{x,y,width:w,height:h,fill:"#1c303b"},g);
    el("rect",{x,y,width:w,height:h,fill:color,"fill-opacity":hit ? 0.34 : active ? 0.31 : 0.18,
      stroke:active && !hit?"#74fff2":color,"stroke-width":hit?2.5:active || linked?2:1,
      "stroke-dasharray":hit && active?"6 2":!hit && !active && !linked && role && role.status!=="capacitive"?"3 2":"none"},g);
    if(w>96 && h>64 && n.children.length && !n.hard) {
      for(const c of n.children) {
        if(c.w===0)continue;
        const b=model.preview(n,c),cw=b.w*cam.s,ch=b.h*cam.s;
        if(cw<1||ch<1)continue;
        el("rect",{x:x+b.x*cam.s,y:y+b.y*cam.s,width:cw,height:ch,fill:color,"fill-opacity":".045",stroke:color,"stroke-opacity":".28","stroke-width":.8,"pointer-events":"none"},g);
      }
    }
    if(w>=9 && h>=9) {
      const len=Math.min(9,w*.23,h*.23);
      const turn=n.orientation%4;
      const mx=n.orientation>=4?-1:1;
      const ux=[1,0,-1,0][turn]*mx, uy=[0,1,0,-1][turn]*mx;
      const vx=[0,-1,0,1][turn], vy=[1,0,-1,0][turn];
      const px=x+(ux+vx>0?2:w-2), py=y+(uy+vy>0?2:h-2);
      el("path",{d:"M "+(px+ux*len)+" "+(py+uy*len)+" L "+px+" "+py+" l "+vx*len*.55+" "+vy*len*.55,
        fill:"none",stroke:active?"#fff":color,"stroke-width":1.8,"pointer-events":"none"},g);
    }
    if(w>32 && h>14) {
      const large=w>130 && h>65;
      const label=pair && w<100?(side===0?"A":"B"):large?displayName(n):n.id, px=large?Math.min(21,Math.max(13,w/12)):11;
      const maxLen=Math.max(1,Math.floor((w-9)/(px*.64)));
      const visible=label.length>maxLen?label.slice(0,Math.max(1,maxLen-1))+"…":label;
      const attrs={fill:"#eff8f4","font-size":px,"font-weight":600,"paint-order":"stroke",stroke:"#233a42","stroke-width":3,"stroke-linejoin":"round"};
      el("text",{...attrs,x:x+(large?12:4),y:y+(large?25:Math.min(15,h-1))},g,visible);
      if(large) el("text",{x:x+12,y:y+44,fill:"#d4e7e3","font-size":12,"paint-order":"stroke",stroke:"#233a42","stroke-width":2.5},g,n.id+"  ·  "+(role?role.label:n.kind==="analog"?F.short(n.master):theme(n)[0]));
    }
  }
  function draw() {
    clearPreview();
    schematic.sync(current,chosen,selected,tracedNet);
    $("layoutLocate").disabled=!chosen.size;
    if(!cam)fit();
    svg.replaceChildren();
    const b=bounds(), [x,y]=screen(b.x,b.y), w=b.w*cam.s,h=b.h*cam.s;
    el("rect",{x,y,width:w,height:h,fill:"#1d333f","fill-opacity":.35,stroke:"#acc5c7","stroke-dasharray":"4 4","stroke-width":1},svg);
    if(!current.hard) {
      el("text",{x,y:y-7,fill:"#a0bbbb","font-size":11},svg,fmt(b.w,1)+" µm");
      const unit=10**Math.floor(Math.log10(85/cam.s));
      const step=[1,2,5,10].filter(v=>v*unit*cam.s<=100).at(-1)||1;
      $("ruler").style.width=step*unit*cam.s+"px";$("ruler").textContent=fmt(step*unit,3)+" µm";
    }
    $("ruler").hidden=current.hard;
    const {nodes:hits,pairs}=report(current);
    const rt=showRouting ? currentRouting() : null;
    if(rt) paintGuardRings(rt);
    const nodes=current.children.filter(n=>n!==selected);
    if(current.children.includes(selected)) nodes.push(selected);
    nodes.forEach(n=>paintBlock(n,hits.has(n)));
    if(rt) paintRoutingOverlay(rt);
    updateRoutingUI();
    for(const pair of pairs) {
      const [px,py]=screen(pair.x,pair.y);
      el("rect",{x:px,y:py,width:pair.w*cam.s,height:pair.h*cam.s,fill:"#ff596d","fill-opacity":.22,
        stroke:"#ff9aa6","stroke-width":1,"stroke-dasharray":"3 3","pointer-events":"none"},svg);
    }
    $("overlapWarning").hidden=!pairs.length;
    let ancestor=current.parent;
    while(ancestor && !report(ancestor).pairs.length)ancestor=ancestor.parent;
    const examples=pairs.slice(0,3).map(p=>p.a.slice(current.path.length+1)+" ↔ "+p.b.slice(current.path.length+1));
    $("alert").textContent=[
      pairs.length?pairs.length+" 对重叠 · "+examples.join("、")+(pairs.length>examples.length?" 等":""):"",
      ancestor?"上层 "+ancestor.path+" 有重叠":""
    ].filter(Boolean).join(" ｜ ");
    const routedCount=Object.keys(routingPlan?.masters||{}).length;
    $("hint").textContent=message || (
      showRouting && !rt ? "已开启连线显示 · 当前模块暂无布线数据（当前工作区含 "+routedCount+" 个已布线模块，可点击 Auto Routing 或反向导入）" :
      showRouting && rt ? "连线与 Guard Ring 已显示 · 点击金属线/护环/端口可双向高亮原理图 · 点击右下角图例可按层过滤" :
      current.hard?"标准单元外框取自 layout，内部 MOS 按逻辑展示":"同类贴边吸附 · Alt 拖动自由摆放 · Ctrl+单击复选 · R 顺转"
    );
  }
  function render(){tree();info();draw();}
  function only(n) {
    tracedNet=null;
    chosen.clear();if(n && n.w && n.h)chosen.add(n);
    selected=n||current;
  }
  function toggleSelection(n) {
    tracedNet=null;
    if(chosen.has(n))chosen.delete(n);else chosen.add(n);
    selected=chosen.has(n)?n:([...chosen].at(-1)||current);
  }
  function selectMembers(nodes,additive) {
    tracedNet=null;
    const remove=additive && nodes.every(n=>chosen.has(n));
    if(!additive)chosen.clear();
    for(const n of nodes) {
      if(remove)chosen.delete(n);
      else if(n.w && n.h)chosen.add(n);
    }
    selected=(!remove && nodes.at(-1)) || [...chosen].at(-1) || current;
    lastClick=null;message="";tree();details();draw();
  }
  const schematic=SchematicView({
    svg:$("schSvg"),atlas:globalThis.SCHEMATICS,revision:data.revision,onEnter:go,
    onTrace:net=>{
      chosen.clear();selected=current;tracedNet=net;lastClick=null;message="";tree();details();draw();
    },
    onPick:selectMembers
  });
  function transform(op) {
    if(drag || current.hard || !chosen.size)return;
    const before=positionState();
    model.transformGroup([...chosen],op);
    remember(before);message="";render();
  }
  $("rotate").onclick=()=>transform("clockwise");
  $("flipX").onclick=()=>transform("horizontal");
  $("flipY").onclick=()=>transform("vertical");
  document.addEventListener("keydown",ev=>{
    if(ev.defaultPrevented || ev.key.toLowerCase()!=="r" || ev.altKey || ev.metaKey ||
       (ev.ctrlKey && ev.shiftKey) || ev.target.closest("input,textarea,select,[contenteditable=true]") ||
       !chosen.size || current.hard)return;
    ev.preventDefault();
    if(!ev.repeat)transform(ev.ctrlKey?"vertical":ev.shiftKey?"horizontal":"clockwise");
  },true);
  // Keep the saved model untouched. Coalesce moves while one audit is in flight.
  // Build tooltips only for wires the pointer actually reaches.
  svg.addEventListener("pointerover",({target})=>{
    if(!target.wireSegment || target.firstChild)return;
    const [layer,net,,,,,width,role="sig"]=target.wireSegment;
    el("title",{},target,net+" · "+layer+" ("+role+") · 宽 "+fmt(width,2)+" µm"+
      (current===root?" · Shift 拖动只读预览":""));
  });
  let preview=null, presented=0;
  function clearPreview() {
    if(!preview)return;
    const p=preview;
    preview=null;
    if(p.pid!==null && p.wire.hasPointerCapture(p.pid))p.wire.releasePointerCapture(p.pid);
    if(p.paint!=null)cancelAnimationFrame(p.paint);
    p.overlay.remove();
    p.status.remove();
  }
  // Share one decoder across drags. Transfer bytes instead of cloning
  // potentially large findings arrays onto the UI thread.
  let decoder;
  function previewDecoder() {
    self.onmessage=({data,ports})=>{
      try {
        const {token,seq,report}=JSON.parse(new TextDecoder().decode(data));
        ports[0].postMessage({token,seq,report:{ok:report.ok,counts:report.counts}});
      } catch {ports[0].postMessage(null);}
    };
  }
  async function readPreview(response) {
    const summary=response.headers.get("X-Floorplan-Preview");
    if(summary) {
      // Keep the complete evidence available to browser tooling. Stream
      // large reports without assembling another contiguous JS buffer.
      if(response.body && Number(response.headers.get("Content-Length"))>65536)
        response.body.pipeTo(new WritableStream()).catch(()=>{});
      else response.arrayBuffer().catch(()=>{});
      return JSON.parse(summary);
    }
    if(decoder===undefined) {
      const url=URL.createObjectURL(new Blob(["("+previewDecoder.toString()+")()"],
        {type:"text/javascript"}));
      try {
        decoder=new Worker(url);
        decoder.onerror=()=>{decoder?.terminate();decoder=null;};
      } catch {decoder=null;}
      finally {URL.revokeObjectURL(url);}
    }
    if(!decoder)return response.json();
    const bytes=await response.arrayBuffer();
    if(!decoder)return JSON.parse(new TextDecoder().decode(bytes));
    return new Promise((resolve,reject)=>{
      const {port1,port2}=new MessageChannel();
      const timer=setTimeout(()=>{port1.close();reject(Error("preview timeout"));},3000);
      port1.onmessage=({data})=>{
        clearTimeout(timer);
        port1.close();
        if(data)resolve(data);else reject(Error("invalid preview"));
      };
      decoder.postMessage(bytes,[bytes,port2]);
    });
  }
  function previewPayload(session,coords) {
    if(!session.token || session.base>0xffffffff)return JSON.stringify({...session,coords});
    const view=new DataView(new ArrayBuffer(56));
    view.setUint32(0,0x46504431); // FPD1, UUID, sequence, four doubles
    for(let i=0;i<16;i++)view.setUint8(4+i,parseInt(session.token.slice(i*2,i*2+2),16));
    view.setUint32(20,session.base,true);
    coords.forEach((v,i)=>view.setFloat64(24+i*8,v,true));
    return view.buffer;
  }
  async function auditMove(p) {
    if(p.busy)return;
    p.busy=true;
    try {
      while(preview===p && p.next) {
        const coords=p.next;
        p.next=null;
        const body=previewPayload(p.session,coords);
        const response=await fetch("/api/wire-preview",{
          method:"POST",body,headers:{"X-Floorplan":"1",
            "Content-Type":typeof body==="string"?"application/json":"application/octet-stream"}
        });
        if(!response.ok)throw Error();
        const {token,seq,report}=await readPreview(response);
        p.session={token,base:seq};
        if(preview!==p)continue;
        if(p.next) {
          // A burst can return to the exact in-flight position. Use the
          // freshly checked reply in that case only. A different position
          // still needs a new audit with the updated token and sequence.
          if(!coords.every((value,i)=>value===p.next[i]))continue;
          p.next=null;
        }
        const counts=Object.entries(report.counts).filter(([,n])=>n).map(([k,n])=>k+" "+n);
        const label=document.createElement("span");
        label.style.display="block";
        label.setAttribute("elementtiming","wire-result-"+(++presented));
        label.textContent="只读预览 · "+(report.ok?"通过":"未通过")+" "+counts.join(" · ")+" ×";
        p.pending=false;
        p.status.replaceChildren(label);
      }
    } catch {
      if(preview===p) {
        if(p.pid!==null && p.wire.hasPointerCapture(p.pid))p.wire.releasePointerCapture(p.pid);
        p.pid=null;
        p.status.textContent="预览不可用或已过期，请刷新后重试 ×";
      }
    } finally {p.busy=false;}
  }
  function showPending(p) {
    p.pending=true;
    p.status.textContent="只读预览 · 检查中…";
  }
  function moveWire(ev,final=false) {
    const p=preview;
    const dx=ev.clientX-p.x,dy=ev.clientY-p.y;
    const changed=dx!==p.dx || dy!==p.dy;
    if(changed){p.dx=dx;p.dy=dy;}
    if(final && !changed && p.paint==null)return;
    if(final) {
      // Release must leave the ghost at the final coordinates even if the
      // previous raw sample already queued a transform for the next frame.
      if(p.paint!=null)cancelAnimationFrame(p.paint);
      p.paint=null;
      if(!changed && p.busy && !p.pending)showPending(p);
      p.ghost.style.transform="translate3d("+dx+"px,"+dy+"px,0)";
    } else if(changed && p.paint==null) {
      p.paint=requestAnimationFrame(()=>{
        p.paint=null;
        if(preview!==p)return;
        p.ghost.style.transform="translate3d("+p.dx+"px,"+p.dy+"px,0)";
        if(p.busy && !p.pending)showPending(p);
      });
    }
    if(!changed)return;
    p.next=p.seg.slice(2,6).map((v,i)=>v+(i%2?dy:dx)/p.scale);
    // Start the request before touching label layout. A fast first
    // response can replace the hint directly. Never leave an old verdict
    // visible for changed coordinates, even if the next frame is delayed.
    auditMove(p);
    if(!p.pending && (final || p.status.firstElementChild))showPending(p);
  }
  svg.addEventListener("pointerdown",ev=>{
    if(ev.button!==0 || drag)return;
    clearPreview();
    const seg=ev.target.wireSegment;
    if(!ev.shiftKey || !seg || current!==root)return;
    ev.stopImmediatePropagation();
    // Wire rectangles already use CSS pixels. Clip the composited ghost
    // independently so a drag never changes the dense SVG subtree.
    const overlay=document.createElement("div");
    overlay.id="wireOverlay";
    overlay.style.cssText="position:absolute;inset:0;overflow:hidden;pointer-events:none;contain:strict";
    const ghost=document.createElement("div");
    ghost.style.cssText="position:absolute;will-change:transform;outline:1px dashed white";
    for(const [attr,key] of [["x","left"],["y","top"],["width","width"],["height","height"]])
      ghost.style[key]=ev.target.getAttribute(attr)+"px";
    ghost.style.backgroundColor=ev.target.getAttribute("fill")||metalStyle(seg[0]).color;
    ghost.style.opacity=".65";
    overlay.append(ghost);
    svg.after(overlay);
    const status=document.createElement("button");
    status.id="wirePreview";
    status.style.cssText="position:fixed;bottom:16px;left:15%;max-width:70%;z-index:100;background:#142539;color:white;padding:10px";
    status.onclick=clearPreview;
    document.body.append(status);
    preview={pid:ev.pointerId,wire:ev.target,x:ev.clientX,y:ev.clientY,scale:cam.s,seg,overlay,ghost,status,
      dx:0,dy:0,session:{master:root.master,index:ev.target.wireIndex,expected:seg}};
    // Preserve the original target during capture: transferring capture to
    // the SVG produces unnecessary pointer/mouse boundary events before
    // the first aligned move. All drag listeners still receive bubbling events.
    preview.wire.setPointerCapture(ev.pointerId);
    status.textContent="移动导线以预览 · 不保存 ×";
  });
  // Raw updates may precede frame-aligned pointermove. Ignore the duplicate
  // move (and older coalesced coordinates) once a raw sample has arrived.
  svg.addEventListener("pointerrawupdate",ev=>{
    if(preview?.pid!==ev.pointerId)return;
    preview.raw=true;
    moveWire(ev);
  },{passive:true});
  svg.addEventListener("pointermove",ev=>{
    if(preview?.pid===ev.pointerId && !preview.raw)moveWire(ev);
  });
  svg.addEventListener("pointerup",ev=>{
    if(preview?.pid===ev.pointerId){
      moveWire(ev,true);
      preview.pid=null;
      if(!preview.dx && !preview.dy)clearPreview();
    }
  });
  svg.addEventListener("pointercancel",ev=>{
    if(preview?.pid===ev.pointerId)clearPreview();
  });
  svg.addEventListener("lostpointercapture",ev=>{
    if(preview?.pid===ev.pointerId && ev.target===preview.wire &&
       !preview.wire.hasPointerCapture(ev.pointerId))clearPreview();
  });
  svg.addEventListener("pointerdown",ev=>{
    if(ev.button!==0 || drag)return;
    const routeNet=showRouting ? ev.target.closest("[data-route-net]")?.getAttribute("data-route-net") : null;
    const node=all.get(ev.target.closest("[data-block]")?.getAttribute("data-block"));
    const [x,y]=point(ev);
    svg.focus({preventScroll:true});
    if(routeNet && !ev.altKey) {
      traceNetByName(routeNet);return;
    }
    if(ev.ctrlKey && node) {
      toggleSelection(node);lastClick=null;tree();details();draw();return;
    }
    if(node && !chosen.has(node))only(node);
    else if(node)selected=node;
    const members=node && !current.hard?[...chosen].map(n=>({n,x:n.x,y:n.y})):[];
    drag={pid:ev.pointerId,n:members.length?node:null,clicked:node,members,x,y,cx:cam.cx,cy:cam.cy,scale:cam.s,changed:false};
    tree();details();draw();
    svg.setPointerCapture(ev.pointerId);svg.classList.add("dragging");
  });
  svg.addEventListener("pointermove",ev=>{
    if(!drag || drag.pid!==ev.pointerId)return;
    const [x,y]=point(ev),dx=x-drag.x,dy=y-drag.y;
    if(!drag.changed && Math.hypot(dx,dy)<3)return;
    if(!drag.changed && drag.n)drag.before=positionState();
    drag.changed=true;message="";
    if(drag.n) {
      for(const start of drag.members){start.n.x=start.x+dx/drag.scale;start.n.y=start.y+dy/drag.scale;}
      if(!ev.altKey)P.snap(current,drag.members.map(m=>m.n),cam.s);
      model.commit(current);
      info();
    } else {cam.cx=drag.cx-dx/drag.scale;cam.cy=drag.cy-dy/drag.scale;}
    draw();
  });
  let lastClick=null;
  function finish(ev,cancel=false) {
    if(!drag || drag.pid!==ev.pointerId)return;
    const d=drag;drag=null;svg.classList.remove("dragging");
    if(svg.hasPointerCapture(ev.pointerId))svg.releasePointerCapture(ev.pointerId);
    if(cancel && d.before){applyState(d.before);render();return;}
    if(d.changed && d.n)remember(d.before);
    if(!cancel && !d.changed) {
      const node=all.get(document.elementFromPoint(ev.clientX,ev.clientY)?.closest("[data-block]")?.getAttribute("data-block"));
      const now=performance.now();
      if(node?.children.length && lastClick?.node===node && now-lastClick.time<420){lastClick=null;go(node);}
      else {lastClick={node,time:now};only(d.clicked);tree();details();draw();}
    }else lastClick=null;
  }
  svg.addEventListener("pointerup",ev=>finish(ev));svg.addEventListener("pointercancel",ev=>finish(ev,true));
  svg.addEventListener("wheel",ev=>{ev.preventDefault();if(!drag)zoom(ev.deltaY<0?1.16:1/1.16,point(ev));},{passive:false});
  function blocksAt(layer) {
    return layer.children.filter(n=>n.w>0 && n.h>0).map(n=>({
      path:n.path,master:n.master,kind:n.kind,deviceNets:n.spec.deviceNets,role:theme(n)[0],x:n.x,y:n.y,w:n.w,h:n.h,orientation:n.orientation,
      initial:opening.get(n.path),nets:n.spec.nets,
      ...(n.spec.owner?{owner:n.spec.owner,copy:n.spec.copy,finger:n.spec.finger,
        ...(n.spec.mos?{mos:n.spec.mos,channelAxes:P.channelAxes(n)}:{})}:{})
    }));
  }
  function requestStatus() {
    const disabled=chat.pending || current.hard || !current.children.some(c=>c.w>0);
    $("auto").disabled=disabled;
    $("autoRoute").disabled=disabled;
    $("reverseImport").disabled=chat.pending || current.hard;
    $("generateOa").disabled=disabled;
    $("requestPanel").hidden=!chat.status;
    $("requestStatus").textContent=chat.status;
    $("cancelReq").hidden=!chat.pending;
  }
  async function reloadRoutingFromServer() {
    try {
      const res=await fetch("/api/routing",{cache:"no-store",signal:AbortSignal.timeout(6000)});
      if(!res.ok)return false;
      const fresh=await res.json();
      if(fresh && fresh.masters) {
        routingPlan=fresh;
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }
  const chat=FloorplanChat({
    snapshot:(action="floorplan",actionOptions={})=>{
      const {nodes,pairs}=report(current), blocks=blocksAt(current);
      const dummyDevices=PlacementReview.dummyDevices(data.cells[current.master].items);
      const rt=currentRouting();
      return {
        design:data.revision,layoutSchema:5,action,actionOptions,
        layer:current.path,master:current.master,units:"µm",
        masterInstances:model.uses(current),
        bounds:bounds(),selected:[...chosen].map(n=>n.path),blocks,
        userGuidance:guidance.value,dummyDevices,
        hasRouting:Boolean(rt),routingSummary:rt?.summary || null,
        planEdition:editionTag,planHash:planHashTag || null,review:PlacementReview.inspect(blocks,physicalPlan?.notes?.[current.master] ?? review.notes[current.master],dummyDevices),
        overlaps:[...nodes].map(n=>n.path),overlapPairs:pairs,
        matchGroups:P.matchReview(current),collisionLeaves:collisionGeometry(current),intent:PlacementReview.intent
      };
    },
    canApply:()=>!drag,
    applyAnswer:async (snap,answer,agent="AI")=>{
      const layer=all.get(snap.layer);
      const action=snap.action || "floorplan";
      if(!layer || snap.design!==data.revision)
        return "设计版本已变化，本次结果已过期。";
      if(action==="floorplan" && (JSON.stringify(blocksAt(layer))!==JSON.stringify(snap.blocks) ||
          JSON.stringify(collisionGeometry(layer))!==JSON.stringify(snap.collisionLeaves)))
        return "布局已更新，本次结果已过期。可用当前草图重新提交。";
      if(!answer || typeof answer.reason!=="string")return "协作结果格式无效";
      const moves=Array.isArray(answer.moves)?answer.moves:[];
      if(answer.orientations && (typeof answer.orientations!=="object" || Array.isArray(answer.orientations) ||
        Object.keys(answer.orientations).some(p=>!moves.some(m=>m.path===p))))
        return "结果含无效朝向，已保留手摆。";
      let movedCount=0;
      if(moves.length) {
        const edits=[],seen=new Set();
        for(const m of moves) {
          const n=all.get(m.path);
          if(!n || n.parent!==layer || seen.has(n) || !Number.isFinite(m.x) || !Number.isFinite(m.y))
            return "结果含无效位置，已保留手摆。";
          seen.add(n);
          const orientation=answer.orientations?.[m.path] ?? n.orientation;
          if(!Number.isInteger(orientation) || orientation<0 || orientation>7)return "结果含无效朝向，已保留手摆。";
          if(n.x!==m.x || n.y!==m.y || n.orientation!==orientation)edits.push([n,m.x,m.y,orientation]);
        }
        const before=positionState();
        for(const [n,x,y,o] of edits){n.orientation=o;n.x=x;n.y=y;}
        model.commit(layer);
        if(report(layer).pairs.length){applyState(before);render();return "建议位置仍有晶体管或标单交叠，已保留手摆。"+answer.reason;}
        if(edits.length){remember(before);movedCount=edits.length;}
      }
      let routingUpdated=false;
      if(answer.routing && typeof answer.routing==="object") {
        if(!routingPlan.masters)routingPlan.masters={};
        routingPlan.masters[snap.master]=answer.routing;
        routingUpdated=true;
      } else if(answer.reloadRouting) {
        routingUpdated=await reloadRoutingFromServer();
      }
      if(routingUpdated)showRouting=true;
      finishGuidance(snap);
      render();
      if(action==="routing")return agent+" 已更新 "+F.short(snap.master)+" 布线 · "+answer.reason;
      if(action==="reverse_import")return agent+" 已完成反向导入 · "+answer.reason;
      if(action==="generate_oa") {
        const revTag=snap.actionOptions?.independentReview?"（已启用独立复核）":"";
        return agent+" 已完成 Virtuoso 版图任务"+revTag+" · "+answer.reason;
      }
      if(!movedCount) {
        const remaining=report(layer).pairs.length;
        return (remaining?"本层仍有 "+remaining+" 对重叠，保留手摆。":agent+" 已复核 · 保留所有位置。")+answer.reason;
      }
      return agent+" 已调整 "+movedCount+" 个实例 · "+answer.reason;
    },
    renderStatus:requestStatus
  });
  $("auto").onclick=()=>chat.submit("floorplan",{});
  $("autoRoute").onclick=()=>chat.submit("routing",{showRouting});
  $("reverseImport").onclick=()=>chat.submit("reverse_import",{includeRouting:Boolean($("reverseIncludeRouting").checked)});
  $("generateOa").onclick=()=>chat.submit("generate_oa",{independentReview:Boolean($("independentReview").checked)});
  $("cancelReq").onclick=()=>chat.cancel();
  $("undo").onclick=()=>{if(!history.length)return;applyState(history.pop());$("undo").disabled=!history.length;message="已撤销上一次排布";save();cam=null;render();};
  $("minus").onclick=()=>zoom(1/1.3);$("plus").onclick=()=>zoom(1.3);
  $("fit").onclick=()=>{cam=null;draw();};
  $("toggleRouting").onclick=()=>{
    showRouting=!showRouting;
    if(showRouting && current===root && location.protocol==="http:")
      fetch("/api/wire-preview",{method:"POST",headers:{"X-Floorplan":"1"},
        body:JSON.stringify({warm:true})}).catch(()=>{});
    if(!showRouting && message.startsWith("正在高亮网络")) message="";
    draw();
  };
  $("find").addEventListener("input",tree);
  $("toggleTree").onclick=()=>{
    const hidden=document.body.classList.toggle("no-tree");
    $("toggleTree").setAttribute("aria-expanded",String(!hidden));
  };
  $("masters").textContent=Object.keys(data.cells).length+" 种 master";
  $("sourceDate").textContent="导入日期 · "+data.stamp.slice(0,4)+"-"+data.stamp.slice(4,6)+"-"+data.stamp.slice(6,8);
  const method=$("methodText");
  for(const line of [
    "数据来自 "+data.top+"/schematic 与下层原理图。进入模块后，画布使用该 master 的局部坐标。编辑内部布局会同步到它的全部调用；在父层移动、旋转或镜像某个实例时，调整的是它在该父 master 内的放置。阵列逐位展开。",
    "各层取实际摆放的外接矩形。模拟 MOS 按并联倍数和栅指数展开，配置为多单元的无源阵列同样可按单元独立移动。相同型号和单元尺寸可贴边吸附，Alt 拖动可暂时关闭吸附。",
    "标准单元使用实测 prBoundary。已有定制 layout 的 bBox 列在实例检查中作参考，也可通过「反向导入版图」将已有 OA 版图的金属、过孔与护环还原到本工作台。",
    "右侧四个协作按钮复用同一「本轮建议 / 要求」输入框：Auto Floorplan 负责布局排布，Auto Routing 负责护环与多层布线规划，反向导入负责从已有 OA layout 提取，生成 Virtuoso 版图支持勾选「独立 Agent 复核网页与实版」执行双审闭环。"
  ]) method.append(html("p","",line));
  const path=new URLSearchParams(location.hash.slice(1)).get("instance") || "";
  const entry=all.get(path);
  if(entry) {
    go(entry);
    if(entry.parent===current)schematic.locate();
  } else {
    const cut=path.lastIndexOf("/"),layer=all.get(path.slice(0,cut)),id=path.slice(cut+1);
    const units=layer?.children.filter(n=>P.owner(n)===id);
    if(units?.length){go(layer);selectMembers(units,false);schematic.locate();locateLayout();}
    else render();
  }
  chat.start();
  let size=[svg.clientWidth,svg.clientHeight];
  new ResizeObserver(()=>{const next=[svg.clientWidth,svg.clientHeight];
    if(!drag && next.some((v,i)=>v!==size[i])){size=next;cam=null;draw();}
  }).observe($("plot"));
})();
