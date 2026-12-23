"use strict";
// Generic recursive cross-hierarchy routing & configurable DRC pre-checker.
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { loadWorkspace } = require("./engine.js");


function rustGeometryAudit(input, binary = process.env.FLOORPLAN_CORE_BIN || "floorplan-core") {
  const r = spawnSync(binary, [], { input: JSON.stringify({ schema: "routing-input-v1", ...input }), encoding: "utf8", timeout: 30000 });
  if (r.error || r.status !== 0) return { available: false, error: String(r.error || r.stderr || "rust checker failed") };
  try { return { available: true, ...JSON.parse(r.stdout) }; } catch (e) { return { available: false, error: String(e) }; }
}

const DEFAULT_RULES = {
  minWidth: { M1: 0.20, M2: 0.24, M3: 0.24, M4: 0.28, M5: 0.36, M6: 1.50 },
  minSpacing: { M1: 0.20, M2: 0.24, M3: 0.24, M4: 0.28, M5: 0.36, M6: 1.50 },
  viaSize: { VIA12: 0.22, VIA23: 0.22, VIA34: 0.22, VIA45: 0.22, VIA56: 0.36 },
  viaSpacing: { VIA12: 0.24, VIA23: 0.24, VIA34: 0.24, VIA45: 0.24, VIA56: 0.36 },
  viaEnclosure: { M1: 0.05, M2: 0.05, M3: 0.05, M4: 0.05, M5: 0.05, M6: 0.30 },
  tolerance: 1e-4
};

function loadRules(rulesPath, workDist) {
  let user = null;
  if (rulesPath) {
    user = JSON.parse(fs.readFileSync(rulesPath, "utf8").replace(/^\uFEFF/, ""));
    if (user.metal_rules) user = user.metal_rules;
  } else if (workDist) {
    const sc = path.join(workDist, "signoff-config.json");
    if (fs.existsSync(sc)) {
      const parsed = JSON.parse(fs.readFileSync(sc, "utf8").replace(/^\uFEFF/, ""));
      if (parsed && parsed.metal_rules) user = parsed.metal_rules;
    }
  }
  if (!user) return DEFAULT_RULES;
  return {
    minWidth: { ...DEFAULT_RULES.minWidth, ...(user.minWidth || {}) },
    minSpacing: { ...DEFAULT_RULES.minSpacing, ...(user.minSpacing || {}) },
    viaSize: { ...DEFAULT_RULES.viaSize, ...(user.viaSize || {}) },
    viaSpacing: { ...DEFAULT_RULES.viaSpacing, ...(user.viaSpacing || {}) },
    viaEnclosure: { ...DEFAULT_RULES.viaEnclosure, ...(user.viaEnclosure || {}) },
    tolerance: user.tolerance ?? DEFAULT_RULES.tolerance
  };
}

function transformPoint(x, y, o) {
  let tx = o >= 4 ? -x : x;
  let ty = y;
  const r = o % 4;
  if (r === 1) return [-ty, tx];
  if (r === 2) return [-tx, -ty];
  if (r === 3) return [ty, -tx];
  return [tx, ty];
}

function transformRect(x0, y0, x1, y1, tx, ty, o) {
  const [ax, ay] = transformPoint(x0, y0, o);
  const [bx, by] = transformPoint(x1, y1, o);
  return [
    Math.min(ax, bx) + tx,
    Math.min(ay, by) + ty,
    Math.max(ax, bx) + tx,
    Math.max(ay, by) + ty
  ];
}

function boxGap(a, b) {
  const dx = Math.max(0, Math.max(a[0] - b[2], b[0] - a[2]));
  const dy = Math.max(0, Math.max(a[1] - b[3], b[1] - a[3]));
  if (dx === 0 && dy === 0) return -Math.min(Math.min(a[2], b[2]) - Math.max(a[0], b[0]), Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return Math.hypot(dx, dy);
}

function resolveNet(localNet, netMap, prefix) {
  if (netMap && Object.hasOwn(netMap, localNet)) return netMap[localNet];
  return prefix ? `${prefix}/${localNet}` : localNet;
}

// One workspace per cache. Model or placement changes invalidate every transform.
// Routing edits invalidate only targets whose flattened dependencies changed.
function createAuditCache() {
  return {masters:new Map(),revision:0,windows:new Map(),orders:new Map(), pieces:new Map(), reports:new Map(), stats:{jsonLoads:0,reusedWires:0,endpointChecks:0,patchedWires:0,nativeSpacing:0,localNets:0,restoredNets:0,rebuiltWires:0,sent:0,omitted:0,wireBytes:0,resyncs:0,skipped:0,netHits:0,netChecks:0,indexHits:0,hits:0, reused:0, built:0, resets:0}};
}

function remember(map, key, value, limit) {
  if (!map.has(key) && map.size >= limit) map.delete(map.keys().next().value);
  map.set(key, value);
}

function snapshot(dist, files, capture) {
  const h = require("node:crypto").createHash("sha256");
  for (const file of files) {
    try {
      const bytes = fs.readFileSync(path.join(dist,file));
      capture?.(path.join(dist,file),bytes);
      h.update(String(bytes.length)+":").update(bytes);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      capture?.(path.join(dist,file),null);
      h.update("-");
    }
  }
  return h.digest("hex");
}

// Only the generated single JSON assignment takes this path. Custom
// JavaScript (including additional statements) still runs through require.
function readRouting(file, cache, privatePlan=false) {
  if (!privatePlan) {
    delete require.cache[require.resolve(file)];
    delete globalThis.ROUTING_PLAN;
    delete globalThis.GEMINI_ROUTING_PLAN;
  }
  if (cache) {
    const text = fs.readFileSync(file,"utf8").trim();
    const prefix = /^globalThis\.(ROUTING_PLAN|GEMINI_ROUTING_PLAN)\s*=\s*(?=\{)/.exec(text);
    if (prefix && !text.includes("__proto__")) {
      try {
        const plan = JSON.parse(text.slice(prefix[0].length,text.endsWith(";") ? -1 : undefined));
        if (!privatePlan) globalThis[prefix[1]] = plan;
        cache.stats.jsonLoads++;
        return plan;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
      }
    }
  }
  if (privatePlan) return structuredClone(readRouting(file,null));
  require(file);
  const loaded = globalThis.ROUTING_PLAN || globalThis.GEMINI_ROUTING_PLAN || {masters:{}};
  return loaded;
}

// Intern flat routing tuples by position. Cache copies, since callers can
// mutate the published globals. Each instance still keys its own transform.
function masterSnapshot(cache,id,rt) {
  if (!rt) return null;
  const {wires:segments,...meta} = rt;
  const wires = segments || [];
  const key = JSON.stringify(meta);
  const prior = cache.owner.masters.get(id);
  let changed = prior?.key !== key || prior.wires.length !== wires.length;
  const rows = new Array(wires.length);
  const native = prior?.native && new Array(wires.length);
  for (let i=0;i<wires.length;i++) {
    const a=wires[i], b=prior?.wires[i];
    let equal=b && a.length===b.length;
    for (let j=0;equal && j<a.length;j++) equal=a[j]===b[j];
    if (!equal) changed=true;
    rows[i]=equal ? b : a.slice();
    if (equal && native) native[i]=prior.native[i];
  }
  if (!changed) return prior;
  const snap={key,wires:rows,native,version:++cache.owner.revision};
  remember(cache.owner.masters,id,snap,2048);
  return snap;
}

function* cachedSteps(args, cache, binary) {
  if (!cache) return yield* workspaceSteps(...args);
  const [work, rules, master] = args;
  const dist = path.resolve(work, "dist");
  const files = ["design","initial-plan","reviewed-placement","geometry","shared-layout",
    "placement-review","physical-layout","physical-plan"].map(x=>x+".js");
  const modelKey = JSON.stringify([dist,snapshot(dist,files)]);
  if (cache.modelKey !== modelKey) {
    cache.modelKey = modelKey;
    cache.loaded = null;
    cache.masters.clear();
    cache.windows.clear();
    cache.orders.clear();
    cache.pieces.clear();
    cache.reports.clear();
    cache.stats.resets++;
  }
  function binaryVersion() {
    if (!binary) return null;
    const stat = fs.statSync(binary, {throwIfNoEntry:false, bigint:true});
    return stat ? String(stat.ino)+"/"+stat.ctimeNs : null;
  }
  const version = binaryVersion();
  const inputs = () => JSON.stringify([snapshot(dist,["routing-plan.js","pcell-calibration.json"]),
    loadRules(rules,dist),binary || "",binaryVersion()]);
  const key = inputs();
  const slot = master || "";
  const prior = cache.reports.get(slot);
  const reusable = !binary || path.isAbsolute(binary) && fs.existsSync(binary);
  if (reusable && prior?.key === key) {
    cache.stats.hits++;
    return structuredClone(prior.result);
  }
  // A routing file edit outside this target can reuse its previous report.
  const context = {owner:cache,binaryVersion:version,pieces:cache.pieces,stats:cache.stats,prior:reusable ? prior : null};
  const result = yield* workspaceSteps(work,rules,master,context);
  if (JSON.stringify([dist,snapshot(dist,files)]) !== modelKey) {
    cache.modelKey = null;
    return result;
  }
  if (reusable && result.connectivityBackend === (binary ? "rust" : "js") &&
      inputs() === key) {
    remember(cache.reports,slot,{key,dependencies:context.dependencies,result:structuredClone(result)},64);
  }
  return result;
}

function flattenRouting(model, routingPlan, node, tx, ty, outerO, netMap, prefix, outMetals, outVias, cache) {
  const rt = routingPlan?.masters?.[node.master];
  const slot = JSON.stringify([node.master, node.id, prefix]);
  const snap = cache?.snapshots?.get(node.master);
  const key = cache && JSON.stringify([tx,ty,outerO,netMap,snap ? null : rt]);
  const piece = cache?.pieces.get(slot);
  if (piece && piece.key === key && piece.snap === snap) {
    cache.stats.reused++;
    for (const m of piece.metals) outMetals.push(m);
    for (const v of piece.vias) outVias.push(v);
  } else if (rt) {
    const startM = outMetals.length, startV = outVias.length;
    const segments = snap?.wires || rt.wires || [];
    const previous = piece?.key === key ? piece : null;
    for (let i=0; i<segments.length; i++) {
      const seg=segments[i];
      if (previous?.snap && previous.snap.wires[i] === seg) {
        outMetals.push(previous.metals[i]);
        cache.stats.reusedWires++;
        continue;
      }
      const [layer, localNet, x0, y0, x1, y1, width, role = "sig"] = seg;
      const hw = width * 0.5;
      const rx0 = Math.min(x0, x1) - hw;
      const ry0 = Math.min(y0, y1) - hw;
      const rx1 = Math.max(x0, x1) + hw;
      const ry1 = Math.max(y0, y1) + hw;
      const rect = !outerO && !tx && !ty && width>=0 ? [rx0,ry0,rx1,ry1] :
        transformRect(rx0, ry0, rx1, ry1, tx, ty, outerO);
      outMetals.push({
        layer,
        net: resolveNet(localNet, netMap, prefix),
        rect,
        width,
        role,
        source: prefix || node.id
      });
    }
    for (const v of rt.vias || []) {
      const [vtype, localNet, vx, vy, vszRaw] = v;
      const [px, py] = transformPoint(vx, vy, outerO);
      outVias.push({
        vtype,
        net: resolveNet(localNet, netMap, prefix),
        x: px + tx,
        y: py + ty,
        size: Number.isFinite(vszRaw) ? vszRaw : null,
        source: prefix || node.id
      });
    }
    if (cache) {
      cache.stats.built++;
      remember(cache.pieces,slot,{key,snap,metals:outMetals.slice(startM),vias:outVias.slice(startV)},2048);
    }
  }
  if (node.hard || !node.children.length) return;
  for (const child of node.children) {
    if (!child.children.length || child.hard) continue;
    const childO = SharedFloorplan.compose(outerO, child.orientation);
    const childLocal = model.localBox(child);
    const orientedChild = SharedFloorplan.oriented(childLocal, child.orientation);
    // Child local origin in parent frame is (child.x - orientedChild.x, child.y - orientedChild.y)
    const cxLocal = child.x - orientedChild.x;
    const cyLocal = child.y - orientedChild.y;
    const [dx, dy] = transformPoint(cxLocal, cyLocal, outerO);
    const childNetMap = {};
    for (const [pin, parentLocalNet] of Object.entries(child.spec.nets || {})) {
      childNetMap[pin] = resolveNet(parentLocalNet, netMap, prefix);
    }
    const childPrefix = prefix ? `${prefix}/${child.id}` : child.id;
    flattenRouting(model, routingPlan, child, tx + dx, ty + dy, childO, childNetMap, childPrefix, outMetals, outVias, cache);
  }
}

// Both drivers resume the same audit with the response to its single native request.
function auditWorkspace(...args) {
  const audit = workspaceSteps(...args);
  const step = audit.next();
  return step.done ? step.value : audit.next(rustGeometryAudit(step.value)).value;
}

async function auditBatch(requests, cache = createAuditCache()) {
  // Concurrent batches must never publish into another workspace's cache.
  if (cache?.busy) return runBatch(requests, createAuditCache());
  if (cache) cache.busy = true;
  try {
    return await runBatch(requests, cache);
  } finally {
    if (cache) cache.busy = false;
  }
}

// Compare the fields consumed by Rust Wire and the metal sweep directly.
// Geometry records are private snapshots, never exposed in audit results.
function sameMetal(a,b) {
  return a===b || (!!a && a.layer===b.layer && a.width===b.width && a.role===b.role &&
    a.net===b.net && a.source===b.source && a.rect[0]===b.rect[0] &&
    a.rect[1]===b.rect[1] && a.rect[2]===b.rect[2] && a.rect[3]===b.rect[3]);
}

function sameWire(a,b) {
  return a===b || sameMetal(a,b) && a.ends.length===b.ends.length &&
    a.ends.every(([x,y],i)=>x===b.ends[i][0] && y===b.ends[i][1]);
}

// A preview session owns its plan, worker and geometry. Never publish its
// uncommitted coordinates into the workspace or the shared report cache.
// Reuse the digest of the immutable on-disk plan only after comparing every
// byte. Timestamps alone cannot detect same-size replacements on all mounts.
function planVerifier(file) {
  const original=fs.readFileSync(file);
  const digest=require("node:crypto").createHash("sha256").update(original).digest("hex");
  const scratch=Buffer.allocUnsafe(Math.min(original.length+1,256*1024));
  return {digest,verify:()=>compareFile(file,original,scratch)};
}

function compareFile(file,original,scratch) {
  const fd=fs.openSync(file,"r");
  try {
    let offset=0;
    for (;;) {
      const count=fs.readSync(fd,scratch,0,Math.min(scratch.length,original.length-offset+1),null);
      if (!count) {
        if (offset===original.length)return;
        break;
      }
      if (offset+count>original.length || scratch.compare(original,offset,offset+count,0,count)!==0)break;
      offset+=count;
    }
    throw new Error("workspace changed; restart auditEdits");
  } finally {fs.closeSync(fd);}
}

async function* auditEdits(work, edits, {rulesPath, stats={}, isolated=false}={}) {
  const dist = path.resolve(work,"dist");
  const files = ["design","initial-plan","reviewed-placement","geometry","shared-layout",
    "placement-review","physical-layout","physical-plan","routing-plan"].map(x=>x+".js");
  files.push("pcell-calibration.json","signoff-config.json");
  const planPath=path.join(dist,"routing-plan.js");
  const verifier=fs.statSync(planPath,{throwIfNoEntry:false})?.size>=262144
    ? planVerifier(planPath) : null;
  if(verifier)files.splice(files.indexOf("routing-plan.js"),1);
  const binary = process.env.FLOORPLAN_CORE_BIN;
  // Capture exactly the bytes used for the initial digest. Bound extra
  // retained memory and fall back to hashing for larger auxiliary files.
  let auxiliary=[], retained=0;
  const digest=snapshot(dist,files,(file,bytes)=>{
    retained+=bytes?.length || 0;
    if(retained>4*1024*1024)auxiliary=null;
    auxiliary?.push({file,bytes});
  });
  const scratch=auxiliary && Buffer.allocUnsafe(65536);
  const binaryIdentity=()=>{
    const stat=binary && fs.statSync(binary,{bigint:true,throwIfNoEntry:false});
    return stat ? String(stat.ino)+"/"+stat.ctimeNs : null;
  };
  const identity=binaryIdentity(), initialRules=loadRules(rulesPath,dist);
  const rulesJSON=JSON.stringify(initialRules);
  const base=require("node:crypto").createHash("sha256")
    .update(JSON.stringify([dist,digest,verifier?.digest,initialRules,binary,identity])).digest("hex");
  function verify() {
    const io=stats.profile && process.resourceUsage();
    const started=stats.profile && performance.now();
    verifier?.verify();
    const checked=stats.profile && performance.now();
    if(auxiliary) {
      for(const {file,bytes} of auxiliary) {
        if(bytes!==null)compareFile(file,bytes,scratch);
        else if(fs.statSync(file,{throwIfNoEntry:false}))
          throw new Error("workspace changed; restart auditEdits");
      }
    } else if(snapshot(dist,files)!==digest)throw new Error("workspace changed; restart auditEdits");
    // Recheck effective rules as well, including external overrides.
    if(binary!==process.env.FLOORPLAN_CORE_BIN || binaryIdentity()!==identity ||
        JSON.stringify(loadRules(rulesPath,dist))!==rulesJSON)
      throw new Error("workspace changed; restart auditEdits");
    if(stats.profile) {
      stats.planMs+=checked-started;
      stats.verifyMs+=performance.now()-started;
      const after=process.resourceUsage();
      stats.fsRead+=after.fsRead-io.fsRead;
      stats.majorFaults+=after.majorPageFault-io.majorPageFault;
    }
  }
  const owner = createAuditCache();
  const session = {owner,stats:owner.stats,pieces:owner.pieces,isolated};
  const plan = readRouting(path.join(dist,"routing-plan.js"),session,true);
  const rules = loadRules(rulesPath,dist);
  let fast = null, seq = 0;
  function* full() {
    const steps = workspaceSteps(work,rulesPath,null,session,plan);
    const step = steps.next();
    let report = step.value;
    if (!step.done) {
      const reply = yield step.value;
      report = steps.next(reply).value;
    }
    const c = report.counts;
    // Width findings depend only on immutable segment widths. Connectivity
    // findings can change on a proven isolated coordinate replacement.
    fast = report.connectivityBackend==="rust" && !report.devicePlates &&
      !step.value.metals.some(m=>m.role==="device_plate") &&
      !(c.short || c.spacing || c.viaSpacing || c.importedInternal)
      ? {input:step.value,report:structuredClone(report),originals:new Map(),metals:step.value.metals} : null;
    stats.full++;
    return report;
  }
  function* apply(edit) {
    const wires = plan.masters?.[session.rootMaster]?.wires;
    if (!edit || typeof edit!=="object") throw new Error("invalid wire edit");
    const {index,coords} = edit;
    if (Object.keys(edit).some(k=>!["base","index","coords","fingerprint","expected"].includes(k)) ||
        (edit.fingerprint!==undefined && edit.fingerprint!==base) || edit.base!==seq || !Number.isSafeInteger(index) || index<0 || !wires?.[index] ||
        !Array.isArray(coords) || coords.length!==4 || !Array.from(coords).every(Number.isFinite))
      throw new Error("invalid or stale wire edit");
    const seg = wires[index];
    if (edit.expected!==undefined && JSON.stringify(edit.expected)!==JSON.stringify(seg))
      throw new Error("stale wire selection");
    const [layer,net] = seg;
    const width = seg[6], role = seg[7] ?? "sig";
    const [x0,y0,x1,y1] = coords;
    const h = width/2;
    const rect = [Math.min(x0,x1)-h,Math.min(y0,y1)-h,Math.max(x0,x1)+h,Math.max(y0,y1)+h];
    if (!rect.every(Number.isFinite) || !(width>0)) throw new Error("invalid wire geometry");
    wires[index] = [layer,net,...coords,...seg.slice(6)];
    seq++;
    if (!fast) return yield* full();
    if (fast.target && fast.target.net!==net) {
      if (fast.originals.size) return yield* full();
      fast.target = null;
    }
    const original = fast.originals.get(index) || seg;
    if (coords.every((v,i)=>v===original[i+2])) fast.originals.delete(index);
    else fast.originals.set(index,original);
    const {input,report} = fast;
    if (!fast.target) {
      const target = input.nets.find(n=>n.net===net);
      if (!target) return yield* full();
      fast.target = target;
      fast.targets ??= new Map();
      const saved = fast.targets.get(net);
      if (saved) {
        fast.positions = saved.positions;
        fast.foreign = saved.foreign;
      } else {
        fast.positions = new Map();
        let j = 0;
        // Child shapes follow the top-level wires and need no edit index.
        for (let i=0;i<wires.length && j<target.top;i++) {
          if (wires[i][1]===net) fast.positions.set(i,j++);
        }
        fast.foreign = new Map();
        if (fast.targets.size>=4) fast.targets.delete(fast.targets.keys().next().value);
        fast.targets.set(net,{positions:fast.positions,foreign:fast.foreign});
      }
      input.metals = [];
    }
    // Only the moved layer can acquire a new spacing or short violation.
    if (!fast.foreign.has(layer)) {
      const rows = [];
      fast.metals.forEach((m,i)=>{
        if (m.layer===layer && m.net!==net) rows.push({m,i});
      });
      rows.sort((a,b)=>a.m.rect[0]-b.m.rect[0]);
      let end = -Infinity;
      rows.ends = rows.map(r=>end=Math.max(end,r.m.rect[2]));
      fast.foreign.set(layer,rows);
    }
    const min = rules.minSpacing[layer] ?? .20;
    const group = fast.foreign.get(layer) || [];
    let lo=0, hi=group.length;
    while (lo<hi) {
      const mid=Math.floor((lo+hi)/2);
      if (rect[0]-group.ends[mid] > Math.max(0,min-rules.tolerance)) lo=mid+1;
      else hi=mid;
    }
    const result = structuredClone(report);
    result.violations.length = Math.min(result.counts.width,100);
    // Only this wire can introduce a new pair from a clean baseline.
    // Preserve stable sweep order, including equal starts and hierarchy labels.
    const baseMetal = fast.metals[index];
    if (baseMetal?.net!==net || baseMetal.layer!==layer ||
        (fast.conflict!==undefined && fast.conflict!==index)) return yield* full();
    const moved = {...baseMetal,rect};
    for (let i=lo; i<group.length; i++) {
      const {m,i:slot} = group[i];
      if (m.rect[0]-rect[2] >= min-rules.tolerance) break;
      if (rect[0]-m.rect[2] >= min-rules.tolerance) continue;
      const first = rect[0]<m.rect[0] || (rect[0]===m.rect[0] && index<slot);
      checkMetalPair(first?moved:m,first?m:moved,layer,min,rules.tolerance,true,
        result.counts,result.violations);
    }
    const pairs = result.counts.short+result.counts.spacing;
    fast.conflict = pairs || result.counts.importedInternal ? index : undefined;
    const target = fast.target;
    const priorWires = target.wires;
    target.wires = priorWires.slice();
    target.wires[fast.positions.get(index)] = {layer,x0,y0,x1,y1,width,role,rect,ends:[[x0,y0],[x1,y1]]};
    const r = yield input;
    // The transport keeps its last acknowledged arrays. Revert only our
    // local view so its next delta includes both undo and move in one frame.
    if (isolated) {
      target.wires = priorWires;
      fast.originals.clear();
      fast.conflict = undefined;
    }
    if (!validEvidence(r) || r.plates) return yield* full();
    result.counts.openNet = r.opens;
    result.counts.floatingDrop = r.drops;
    result.totalViolations = result.counts.width+pairs+r.opens+r.drops;
    result.ok = result.totalViolations===0;
    result.violations = result.violations.concat(r.findings).slice(0,100);
    stats.local++;
    return result;
  }
  function* preview(edit) {
    const wires=plan.masters?.[session.rootMaster]?.wires;
    const original=wires?.[edit?.index];
    const baseline=fast;
    const report=yield* apply(edit);
    wires[edit.index]=original;
    // A full fallback built its indexes from the temporary geometry.
    if(fast!==baseline)fast=null;
    return report;
  }
  async function* jobs() {
    yield full();
    for await (const edit of edits) {
      verify();
      yield isolated ? preview(edit) : apply(edit);
    }
  }
  stats.full=stats.local=0;
  for await (const report of drive(jobs(),owner,binary)) {
    verify();
    yield {seq,fingerprint:base,report,...(owner.stats.diskHit ? {indexHit:true} : {})};
  }
}

function validEvidence(r) {
  return r.available && r.schema === "workspace-evidence-v1" &&
    [r.plates,r.opens,r.drops].every(x=>Number.isSafeInteger(x) && x>=0) &&
    Array.isArray(r.findings) && r.findings.length===Math.min(100,r.plates+r.opens+r.drops) &&
    r.findings.every(f=>["device_plate_short","open_net","floating_drop"].includes(f?.type));
}

async function runBatch(requests, cache) {
  const binary = process.env.FLOORPLAN_CORE_BIN;
  function* jobs() {
    for (const args of requests) yield cachedSteps(args,cache,binary);
  }
  const results = [];
  for await (const row of drive(jobs(),cache,binary)) results.push(row);
  return results;
}

async function* drive(jobs,cache,binary) {
  if (!binary) {
    for await (const audit of jobs) yield audit.next().value;
    return;
  }
  const child = require("node:child_process").spawn(binary, ["--workspace-worker"],
    {stdio:["pipe","pipe","ignore"]});
  const reader = require("node:readline").createInterface({input:child.stdout});
  const lines = reader[Symbol.asyncIterator]();
  let failed = false;
  function stop() {
    failed = true;
    reader.close();
    child.kill("SIGKILL");
  }
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  let previous = new Map(), seq = 0, legacy = false;
  function compactNet(n) {
    const wires=n.wires;
    if(wires.length<1024)return n;
    const {layer,role,width}=wires[0];
    if(n.top===wires.length && width>0 && wires.every(w=>
        w.layer===layer && w.role===role && w.width===width && w.ends.length===2)) {
      return {...n,wires:{layer,role,width,xy:wires.map(w=>[
        w.ends[0][0],w.ends[0][1],w.ends[1][0],w.ends[1][1]])}};
    }
    return {...n,wires:wires.map(w=>[w.layer,w.rect,w.width,w.role,w.ends])};
  }
  async function exchange(frame) {
    const original=frame;
    if(frame.schema==="workspace-frame-v1" && !frame.base)
      frame={...frame,nets:frame.nets.map(compactNet)};
    const payload = JSON.stringify(frame) + "\n";
    if (cache) cache.stats.wireBytes += Buffer.byteLength(payload);
    child.stdin.write(payload);
    const line = await lines.next();
    if (line.done) throw new Error("worker EOF");
    const reply=JSON.parse(line.value);
    if(reply?.resync && frame!==original && frame.nets.some(n=>!Array.isArray(n.wires))) {
      // A pre-columnar worker requests resync before accepting a full frame.
      const retry=JSON.stringify(original)+"\n";
      cache.stats.wireBytes+=Buffer.byteLength(retry);
      child.stdin.write(retry);
      return JSON.parse((await lines.next()).value);
    }
    return reply;
  }
  async function send(input) {
    if (!cache || legacy) return exchange(input);
    const next = new Map(), order = [], changed = [];
    let patched = 0;
    input.nets.forEach((net,i)=>{
      const {wires,...context} = net;
      const key = JSON.stringify(context);
      const prev = previous.get(net.net);
      next.set(net.net,{i,key,wires});
      if (prev?.key === key && prev.wires.length === wires.length) {
        if (prev.wires===wires) return order.push(prev.i);
        const edits = [];
        for (let j=0; j<wires.length && edits.length<=8; j++) {
          if (!sameWire(prev.wires[j],wires[j])) edits.push([j,wires[j]]);
        }
        if (edits.length===0) return order.push(prev.i);
        if (edits.length<=8 && edits.length<wires.length) {
          patched += edits.length;
          return order.push({from:prev.i,wires:edits});
        }
      }
      order.push(null);
      changed.push(net);
    });
    // Only plate checks need the duplicate flattened metal payload.
    const metals = input.metals.some(m=>m.role==="device_plate") ? input.metals : [];
    const full = {...input, metals, schema:"workspace-frame-v1", seq:seq+1};
    let delta = seq>0 && changed.length < order.length;
    let data = await exchange(delta ? {...full,base:seq,order,nets:changed} : full);
    if (seq === 0 && data?.error === "invalid workspace request") {
      // Older workers understand the full request, not the frame protocol.
      legacy = true;
      return exchange(input);
    }
    if (delta && data?.resync) {
      cache.stats.resyncs++;
      delta = false;
      data = await exchange(full);
    }
    if (data?.seq !== full.seq) throw new Error("worker sequence mismatch");
    previous = next;
    seq = full.seq;
    if (delta) cache.stats.patchedWires += patched;
    cache.stats.sent += delta ? changed.length : order.length;
    cache.stats.omitted += delta ? order.length-changed.length : 0;
    return data;
  }
  try {
    for await (const audit of jobs) {
      let step = audit.next();
      while (!step.done) {
        let reply = {available:false};
        if (!failed) {
          const timer = setTimeout(stop, 30000);
          try {
            const data = await send(step.value);
            if (data?.schema !== "workspace-evidence-v1") throw new Error("worker protocol");
            reply = {...data, available:true};
          } catch {
            stop();
          } finally {
            clearTimeout(timer);
          }
        }
        step = audit.next(reply);
      }
      yield step.value;
    }
  } finally {
    child.stdin.end();
    stop();
  }
}

function checkMetalPair(a,b,layer,minS,tol,native,counts,violations) {
  const g = boxGap(a.rect, b.rect);
  if (g < -tol) {
    const isImportedInternal = a.source === b.source && (a.net.endsWith("/IMPORTED") || b.net.endsWith("/IMPORTED"));
    if (isImportedInternal) { counts.importedInternal++; return; }
    if (native && (a.role === "device_plate" || b.role === "device_plate")) return;
    counts.short++;
    if (a.role === "device_plate" || b.role === "device_plate") counts.devicePlateShort++;
    else if (a.source !== b.source) counts.crossHierarchyShort++;
    if (violations.length < 100) {
      violations.push({ type: (a.role === "device_plate" || b.role === "device_plate") ? "device_plate_short" : "short", layer, netA: a.net, netB: b.net, srcA: a.source, srcB: b.source, overlap: Math.round(-g * 1000) / 1000 });
    }
  } else if (g + tol < minS) {
    const isImportedInternal = a.source === b.source && (a.net.endsWith("/IMPORTED") || b.net.endsWith("/IMPORTED"));
    if (isImportedInternal) { counts.importedInternal++; return; }
    counts.spacing++;
    if (violations.length < 100) {
      violations.push({ type: "spacing", layer, netA: a.net, netB: b.net, srcA: a.source, srcB: b.source, gap: Math.round(g * 1000) / 1000, minSpacing: minS });
    }
  }
}

// Cache only the sweep permutation. Always test current objects, including
// changed widths, nets and Y positions even when X ordering is identical.
function sweepOrder(cache, slot, items, x) {
  if (!cache) return items.sort((a,b)=>x(a)-x(b));
  const prior = cache.owner.orders.get(slot);
  if (prior && prior.starts.length === items.length &&
      items.every((item,i)=>x(item) === prior.starts[i])) {
    cache.stats.indexHits++;
    return prior.order.map(i=>items[i]);
  }
  const starts = items.map(x);
  const order = starts.map((_,i)=>i).sort((a,b)=>starts[a]-starts[b]);
  remember(cache.owner.orders,slot,{starts,order},128);
  return order.map(i=>items[i]);
}

function* workspaceSteps(workDir, rulesPath, targetMaster, cache, preview) {
  // Generated workspace modules install globals. Only reuse a model while
  // its own module bindings remain active, including across separate batches.
  let loaded = cache?.owner.loaded;
  if (!loaded || loaded.shared !== globalThis.SharedFloorplan ||
      loaded.data !== globalThis.FLOORPLAN_DATA || loaded.layout !== globalThis.PhysicalLayout) {
    loaded = {...loadWorkspace(workDir), shared:globalThis.SharedFloorplan,
      data:globalThis.FLOORPLAN_DATA, layout:globalThis.PhysicalLayout};
    if (cache) cache.owner.loaded = loaded;
  }
  const {dist,model} = loaded;
  const rtFile = path.join(dist, "routing-plan.js");
  if (!fs.existsSync(rtFile)) {
    return { ok: true, routedMasters: 0, checks: {}, violations: [] };
  }
  const routingPlan = preview || readRouting(rtFile,cache);
  const rules = loadRules(rulesPath, dist);
  const tol = rules.tolerance;

  const rootNode = targetMaster
    ? [...model.all.values()].find(n => n.master === targetMaster && !n.hard)
    : model.root;
  if (!rootNode) throw new Error("Target master not found: " + targetMaster);

  if (cache) {
    cache.rootMaster = rootNode.master;
    const masters = new Set();
    function visit(node) {
      masters.add(node.master);
      if (!node.hard) for (const child of node.children) {
        if (child.children.length && !child.hard) visit(child);
      }
    }
    visit(rootNode);
    cache.snapshots = new Map();
    for (const id of masters) cache.snapshots.set(id,masterSnapshot(cache,id,routingPlan.masters?.[id]));
    cache.dependencies = JSON.stringify([process.env.FLOORPLAN_CORE_BIN || "",
      cache.binaryVersion, rules, snapshot(dist,["pcell-calibration.json"]),
      Object.keys(routingPlan.masters || {}).length,
      [...cache.snapshots].map(([id,snap]) => [id,snap?.version])]);
    if (cache.dependencies === cache.prior?.dependencies) {
      cache.stats.hits++;
      return structuredClone(cache.prior.result);
    }
  }

  const metals = [];
  const vias = [];
  flattenRouting(model, routingPlan, rootNode, 0, 0, 0, null, "", metals, vias, cache);

  // Inject calibrated device-internal metal plate blockages (e.g. MIM capacitor M5 bottom / M6 top plates)
  const calFile = path.join(dist, "pcell-calibration.json");
  const pcellCal = fs.existsSync(calFile) ? JSON.parse(fs.readFileSync(calFile, "utf8").replace(/^\uFEFF/, "")) : null;
  const calVariants = pcellCal?.variants || {};
  let devicePlateCount = 0;
  for (const child of rootNode.children || []) {
    const calKey = child.spec?.pcellCal;
    const cal = calKey && calVariants[calKey];
    if (!cal || !cal.internalMetalBlockages?.length) continue;
    const cw = child.w, ch = child.h;
    const [rw, rh] = cal.realSize || [cw, ch];
    for (const blk of cal.internalMetalBlockages) {
      if (!blk.layer || !blk.webLocalBox) continue;
      const [bx0, by0, bx1, by1] = blk.webLocalBox;
      // Rotate local box within [0..rw, 0..rh] into child's oriented frame and shift by (child.x, child.y)
      const pts = [[bx0, by0], [bx1, by0], [bx1, by1], [bx0, by1]].map(([px, py]) => {
        const [rx, ry] = transformPoint(px - rw / 2, py - rh / 2, child.orientation || 0);
        return [rx + child.x + cw / 2, ry + child.y + ch / 2];
      });
      const rect = [
        Math.min(...pts.map(p => p[0])),
        Math.min(...pts.map(p => p[1])),
        Math.max(...pts.map(p => p[0])),
        Math.max(...pts.map(p => p[1])),
      ];
      const net = (blk.terminal && child.spec?.nets?.[blk.terminal]) || `${child.id}/${blk.terminal || blk.layer}`;
      metals.push({
        layer: blk.layer,
        net,
        rect,
        width: Math.min(rect[2] - rect[0], rect[3] - rect[1]),
        role: "device_plate",
        source: child.id
      });
      devicePlateCount++;
    }
  }

  const byVtype = new Map();
  for (const v of vias) {
    if (!byVtype.has(v.vtype)) byVtype.set(v.vtype, []);
    byVtype.get(v.vtype).push(v);
  }
  const violations = [];
  const counts = { width: 0, short: 0, spacing: 0, viaSpacing: 0, crossHierarchyShort: 0, devicePlateShort: 0, openNet: 0, floatingDrop: 0, importedInternal: 0 };

  // 4. Top-level net connectivity (open islands & floating wire drops)
  const topRt = routingPlan?.masters?.[rootNode.master] || {};
    const netWires = new Map();
    const netVias = new Map();
    const netPorts = new Map();
    const netBoxes = new Map();
    for (const child of rootNode.children || []) {
      if (child.w <= 0 || child.h <= 0) continue;
      const box = [child.x, child.y, child.x + child.w, child.y + child.h];
      for (const n of Object.values(child.spec?.nets || {})) {
        if (!n) continue;
        if (!netBoxes.has(n)) netBoxes.set(n, []);
        netBoxes.get(n).push(box);
      }
    }
    for (const gr of topRt.guardRings || []) {
      if (!gr.net || !gr.outer) continue;
      if (!netBoxes.has(gr.net)) netBoxes.set(gr.net, []);
      netBoxes.get(gr.net).push(gr.outer);
    }
    for (const p of topRt.ports || []) {
      if (!p.net) continue;
      if (!netPorts.has(p.net)) netPorts.set(p.net, []);
      netPorts.get(p.net).push([p.x, p.y]);
    }
    const topSegments = topRt.wires || [];
    const topSnap = cache?.snapshots.get(rootNode.master);
    const topCache = topSnap && (topSnap.native ??= new Array(topSegments.length));
    for (let i=0; i<topSegments.length; i++) {
      const seg = topSegments[i];
      const [layer, net, x0, y0, x1, y1, width, role = "sig"] = seg;
      if (!net || net === "IMPORTED") continue;
      if (!netWires.has(net)) netWires.set(net, []);
      const stored = topCache?.[i];
      if (stored) {
        netWires.get(net).push(stored);
        continue;
      }
      // Root wires are flattened first in plan order, with identity transform.
      const rect = metals[i].rect;
      const row = {layer,x0,y0,x1,y1,width,role,rect,ends:[[x0,y0],[x1,y1]]};
      if (topCache) topCache[i]=row;
      netWires.get(net).push(row);
    }
    for (const v of topRt.vias || []) {
      const [vtype, net, vx, vy, vszRaw] = v;
      if (!net || net === "IMPORTED") continue;
      const m = /^VIA(\d+)(\d+)$/i.exec(String(vtype || ""));
      const layers = m ? [`M${m[1]}`, `M${m[2]}`] : [];
      if (!netVias.has(net)) netVias.set(net, []);
      netVias.get(net).push({ vtype, x: vx, y: vy, size: Number.isFinite(vszRaw) ? vszRaw : 0.36, layers });
    }
    const POWER_NETS = new Set(["VDD", "GND", "VSS", "AVDD", "AVSS", "DVDD", "DVSS"]);

    let native = null;
    if (process.env.FLOORPLAN_CORE_BIN) {
      const bounds = model.localBox(rootNode);
      const nets = [];
      const childMetals = new Map(), childVias = new Map();
      for (const [items, groups] of [[metals,childMetals],[vias,childVias]]) {
        for (const item of items) {
          if (!netWires.has(item.net) || item.source === rootNode.id) continue;
          if (!groups.has(item.net)) groups.set(item.net,[]);
          groups.get(item.net).push(item);
        }
      }
      for (const [net, list] of netWires) {
        if (POWER_NETS.has(net)) continue;
        const wires = list.slice();
        for (const m of childMetals.get(net) || []) wires.push({...m, ends:[]});
        const cuts = [...(netVias.get(net) || [])];
        for (const v of childVias.get(net) || []) {
          const match = /^VIA(\d+)(\d+)$/i.exec(v.vtype);
          if (match) cuts.push({...v, size:v.size ?? 0.36, layers:["M"+match[1],"M"+match[2]]});
        }
        nets.push({net, top:list.length, wires, vias:cuts,
          ports:netPorts.get(net)||[], boxes:netBoxes.get(net)||[]});
      }
      const cut_groups = Array.from(byVtype, ([vtype,items])=>({
        vtype, items, size:rules.viaSize[vtype] ?? 0.24, spacing:rules.viaSpacing[vtype] ?? 0.24
      }));
      const r = yield ({schema:"workspace-routing-v1", reuseNets:!!cache, tol, metals, nets,
        cut_groups, graph_stats:!!cache,
        bounds:[bounds.x,bounds.y,bounds.x+bounds.w,bounds.y+bounds.h]});
      if (validEvidence(r)) {
        native = r;
        if (cache) {
          const hits = r.net_hits ?? 0;
          if (r.index_hit) cache.stats.diskHit=true;
          cache.stats.endpointChecks += r.endpoint_checks ?? 0;
          cache.stats.localNets += r.graph_stats?.local_nets ?? 0;
          cache.stats.restoredNets += r.graph_stats?.restored_nets ?? 0;
          cache.stats.rebuiltWires += r.graph_stats?.rebuilt_wires ?? 0;
          cache.stats.netHits += hits;
          cache.stats.netChecks += nets.length - hits;
        }
      } else console.error("Rust workspace audit unavailable, using JS");
    }
  // 1. Minimum metal width
  for (const m of metals) {
    const minW = rules.minWidth[m.layer];
    if (minW && m.width + tol < minW) {
      counts.width++;
      if (violations.length < 100) {
        violations.push({ type: "min_width", layer: m.layer, net: m.net, source: m.source, width: m.width, minWidth: minW });
      }
    }
  }

  // 2. Same-layer different-net shorts & spacing (sweep-line on x0)
  const byLayer = new Map();
  for (const m of metals) {
    if (!byLayer.has(m.layer)) byLayer.set(m.layer, []);
    byLayer.get(m.layer).push(m);
  }
  // Isolated previews check the moved wire against their baseline directly.
  // Skip the redundant per-row reuse table for the initial sweep.
  const sweepCache = cache?.isolated ? null : cache;
  for (const [layer, unsorted] of byLayer.entries()) {
    const minS = rules.minSpacing[layer] ?? 0.20;
    const list = sweepOrder(sweepCache, JSON.stringify([rootNode.master,"layer",layer]), unsorted, a=>a.rect[0]);
    // A clean row is reusable only if its entire old candidate interval
    // is unchanged and the first excluded element is still out of range.
    const slot = JSON.stringify([rootNode.master,layer,minS,tol,!!native]);
    const old = sweepCache?.owner.windows.get(slot);
    const rows = [];
    const dirty = [0];
    if (sweepCache) {
      for (const [i,item] of list.entries()) {
        rows.push({item});
        dirty.push(dirty[i] + Number(!sameMetal(old?.[i]?.item,item)));
      }
      remember(sweepCache.owner.windows,slot,rows,128);
    }
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const end = old?.[i]?.end;
      if (end <= list.length && dirty[i] === dirty[end] &&
          (end === list.length || list[end].rect[0]-a.rect[2] >= minS-tol)) {
        rows[i].end = end;
        sweepCache.stats.skipped++;
        continue;
      }
      const before = counts.short+counts.spacing+counts.importedInternal;
      let j = i+1;
      for (; j < list.length; j++) {
        const b = list[j];
        if (b.rect[0] - a.rect[2] >= minS - tol) break;
        if (a.net === b.net) continue;
        checkMetalPair(a,b,layer,minS,tol,native,counts,violations);
      }
      if (sweepCache && before === counts.short+counts.spacing+counts.importedInternal)
        rows[i].end = j;
    }
  }

  // 3. Same-vtype via spacing
  const spacing = native?.via_spacing;
  if (spacing && [spacing.count,spacing.imported].every(x=>Number.isSafeInteger(x) && x>=0) &&
      Array.isArray(spacing.findings) && spacing.findings.length===Math.min(100,spacing.count) &&
      spacing.findings.every(f=>f?.type==="via_spacing")) {
    counts.viaSpacing += spacing.count;
    counts.importedInternal += spacing.imported;
    violations.push(...spacing.findings.slice(0,100-violations.length));
    if (cache) cache.stats.nativeSpacing++;
  } else for (const [vtype, unsorted] of byVtype.entries()) {
    const sz = rules.viaSize[vtype] ?? 0.24;
    const minS = rules.viaSpacing[vtype] ?? 0.24;
    const list = sweepOrder(cache, JSON.stringify([rootNode.master,"vtype",vtype]), unsorted, a=>a.x);
    const left = [];
    left[list.length] = Infinity;
    for (let j=list.length-1; j>=0; j--)
      left[j] = Math.min(left[j+1],list[j].x-(list[j].size ?? sz)/2);
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const sa = a.size ?? sz;
      const ra = [a.x - sa / 2, a.y - sa / 2, a.x + sa / 2, a.y + sa / 2];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        const sb = b.size ?? sz;
        if (left[j] - ra[2] >= minS - tol) break;
        const rb = [b.x - sb / 2, b.y - sb / 2, b.x + sb / 2, b.y + sb / 2];
        const g = boxGap(ra, rb);
        if (g + tol < minS) {
          const isImportedInternal = a.source === b.source && (a.net.endsWith("/IMPORTED") || b.net.endsWith("/IMPORTED"));
          if (isImportedInternal) { counts.importedInternal++; continue; }
          counts.viaSpacing++;
          if (violations.length < 100) {
            violations.push({ type: "via_spacing", vtype, netA: a.net, netB: b.net, srcA: a.source, srcB: b.source, gap: Math.round(g * 1000) / 1000, minSpacing: minS });
          }
        }
      }
    }
  }

    if (native) {
      counts.short += native.plates;
      counts.devicePlateShort = native.plates;
      counts.openNet = native.opens;
      counts.floatingDrop = native.drops;
      violations.push(...native.findings.slice(0,100-violations.length));
    } else for (const [net, wlist] of netWires.entries()) {
      const vlist = netVias.get(net) || [];
      const plist = netPorts.get(net) || [];
      const blist = netBoxes.get(net) || [];
      // Union-find across wire segments
      const parent = wlist.map((_, i) => i);
      const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      const unite = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
      for (let i = 0; i < wlist.length; i++) {
        for (let j = i + 1; j < wlist.length; j++) {
          if (wlist[i].layer === wlist[j].layer && boxGap(wlist[i].rect, wlist[j].rect) <= tol + 1e-3) {
            unite(i, j);
          }
        }
      }
      for (const v of vlist) {
        if (!v.layers.length) continue;
        const touching = [];
        for (let i = 0; i < wlist.length; i++) {
          const w = wlist[i];
          if (!v.layers.includes(w.layer)) continue;
          const pad = v.size * 0.5 + tol + 0.05;
          if (v.x >= w.rect[0] - pad && v.x <= w.rect[2] + pad && v.y >= w.rect[1] - pad && v.y <= w.rect[3] + pad) {
            touching.push(i);
          }
        }
        for (let k = 1; k < touching.length; k++) unite(touching[0], touching[k]);
      }
      // Stacked vias of the same net at the same (x,y) sharing an intermediate metal layer connect their touching wires
      for (let a = 0; a < vlist.length; a++) {
        for (let b = a + 1; b < vlist.length; b++) {
          const va = vlist[a], vb = vlist[b];
          if (Math.hypot(va.x - vb.x, va.y - vb.y) > Math.max(va.size, vb.size) * 0.5 + 0.15) continue;
          if (!va.layers.some(l => vb.layers.includes(l))) continue;
          const touchAll = [];
          for (const v of [va, vb]) {
            const pad = v.size * 0.5 + tol + 0.05;
            for (let i = 0; i < wlist.length; i++) {
              const w = wlist[i];
              if (v.layers.includes(w.layer) && v.x >= w.rect[0] - pad && v.x <= w.rect[2] + pad && v.y >= w.rect[1] - pad && v.y <= w.rect[3] + pad) {
                touchAll.push(i);
              }
            }
          }
          for (let k = 1; k < touchAll.length; k++) unite(touchAll[0], touchAll[k]);
        }
      }
      const roots = new Set(wlist.map((_, i) => find(i)));
      if (roots.size > 1 && !POWER_NETS.has(net)) {
        counts.openNet++;
        if (violations.length < 100) {
          violations.push({ type: "open_net", net, islands: roots.size, wireCount: wlist.length });
        }
      }
      if (POWER_NETS.has(net)) continue;
      const subMetals = metals.filter(m => m.source !== rootNode.id && m.net === net);
      const topBounds = model.localBox(rootNode);
      for (let i = 0; i < wlist.length; i++) {
        const w = wlist[i];
        const eps = [[w.x0, w.y0], [w.x1, w.y1]];
        for (const [ex, ey] of eps) {
          const atVia = vlist.some(v => v.layers.includes(w.layer) && Math.hypot(v.x - ex, v.y - ey) <= Math.max(w.width, v.size) * 0.75 + 0.15);
          if (atVia) continue;
          const atPort = plist.some(([px, py]) => Math.hypot(px - ex, py - ey) <= w.width * 0.75 + 0.25);
          if (atPort) continue;
          const atPeer = wlist.some((o, j) => j !== i && o.layer === w.layer &&
            ex >= o.rect[0] - 0.12 && ex <= o.rect[2] + 0.12 && ey >= o.rect[1] - 0.12 && ey <= o.rect[3] + 0.12);
          if (atPeer) continue;
          const atSub = subMetals.some(m => m.layer === w.layer &&
            ex >= m.rect[0] - 0.3 && ex <= m.rect[2] + 0.3 && ey >= m.rect[1] - 0.3 && ey <= m.rect[3] + 0.3);
          if (atSub) continue;
          const atBoundary = ex < topBounds.x || ex > topBounds.x + topBounds.w || ey < topBounds.y || ey > topBounds.y + topBounds.h;
          if (atBoundary && (w.role || "").includes("dig")) continue;
          const inBlock = blist.some(([bx0, by0, bx1, by1]) => ex >= bx0 - 0.8 && ex <= bx1 + 0.8 && ey >= by0 - 0.8 && ey <= by1 + 0.8);
          if (!inBlock) {
            counts.floatingDrop++;
            if (violations.length < 100) {
              violations.push({ type: "floating_drop", layer: w.layer, net, x: ex, y: ey });
            }
          }
        }
      }
    }
    const totalViolations = counts.width + counts.short + counts.spacing + counts.viaSpacing + counts.openNet + counts.floatingDrop;
  return {
    connectivityBackend: native ? "rust" : "js",
    ok: totalViolations === 0,
    root: rootNode.master,
    routedMasters: Object.keys(routingPlan.masters || {}).length,
    flattenedMetals: metals.length,
    devicePlates: devicePlateCount,
    flattenedVias: vias.length,
    counts,
    totalViolations,
    violations
  };
}

async function streamEdits(work,rulesPath,file,isolated) {
  const input = file==="-" ? process.stdin : fs.createReadStream(file);
  const lines = require("node:readline").createInterface({input,crlfDelay:Infinity});
  const stats={profile:process.env.FLOORPLAN_PROFILE==="1",verifyMs:0};
  let observer, start, wait, gc=[];
  function schedulerWait() {
    try {
      return Number(fs.readFileSync("/proc/thread-self/schedstat","utf8").split(" ")[1])/1e6;
    } catch {return null;}
  }
  if(stats.profile) {
    const {PerformanceObserver}=require("node:perf_hooks");
    observer=new PerformanceObserver(list=>gc.push(...list.getEntries()));
    observer.observe({entryTypes:["gc"]});
  }
  async function* edits() {
    for await (const line of iterator) if (line.trim()) {
      if(observer) {
        stats.verifyMs=stats.planMs=stats.fsRead=stats.majorFaults=0;
        gc=[];
        wait=schedulerWait();
        start=performance.now();
      }
      yield JSON.parse(line);
    }
  }
  // Attach the iterator before the cold audit, so piped edits are not lost.
  const iterator = lines[Symbol.asyncIterator]();
  let ok = true;
  try {
    for await (const frame of auditEdits(work,edits(),{rulesPath,isolated,stats})) {
      if(observer && frame.seq) {
        const end=performance.now(), after=schedulerWait();
        // GC events are delivered asynchronously. Keep profiling opt-in.
        await new Promise(resolve=>setImmediate(resolve));
        gc.push(...observer.takeRecords());
        const gcMs=gc.reduce((sum,e)=>sum+Math.max(0,Math.min(end,e.startTime+e.duration)-Math.max(start,e.startTime)),0);
        frame.profile={nodeMs:end-start,verifyMs:stats.verifyMs,planMs:stats.planMs,fsRead:stats.fsRead,majorFaults:stats.majorFaults,gcMs,
          runQueueMs:wait===null || after===null ? null : after-wait};
      }
      if (!process.stdout.write(JSON.stringify(frame)+"\n"))
        await require("node:events").once(process.stdout,"drain");
      ok = frame.report.ok;
    }
    if (!ok) process.exitCode=1;
  } finally {
    observer?.disconnect();
    lines.close();
    input.destroy();
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let workDir = null, rulesPath = null, master = null, editsFile = null, isolated = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--rules") rulesPath = args[++i];
    else if (args[i] === "--master") master = args[++i];
    else if (args[i] === "--preview-edits") { isolated=true; editsFile=args[++i]; }
    else if (args[i] === "--edits") editsFile = args[++i];
    else if (!workDir) workDir = args[i];
  }
  if (!workDir || editsFile===undefined || (editsFile!==null && master)) {
    console.error("Usage: node check_routing.js WORK [--rules RULES.json] [--master LIB/CELL | --edits FILE.jsonl|- | --preview-edits FILE.jsonl|-]");
    process.exit(2);
  }
  if (editsFile!==null) {
    streamEdits(workDir,rulesPath,editsFile,isolated).catch(err=>{
      console.error(err.message);
      process.exitCode=2;
    });
  } else {
    const result = auditWorkspace(workDir, rulesPath, master);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exit(1);
  }
}

module.exports = { auditEdits, createAuditCache, auditBatch, auditWorkspace, loadRules, flattenRouting, rustGeometryAudit };
