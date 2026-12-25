"use strict";
// Headless floorplan state engine: dump baseline, compute metrics/HPWL/centroids, and export physical-plan.js with zero-overlap gate.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

function computePlanHash(masters) {
  const canonical = {};
  for (const m of Object.keys(masters || {}).sort()) {
    const slots = masters[m] || {};
    canonical[m] = {};
    for (const id of Object.keys(slots).sort()) {
      canonical[m][id] = slots[id];
    }
  }
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 12);
}

function loadWorkspace(workDir) {
  const dist = path.resolve(workDir, "dist");
  for (const name of ["design", "initial-plan", "reviewed-placement", "geometry", "shared-layout", "placement-review", "physical-layout"]) {
    const file = path.join(dist, name + ".js");
    delete require.cache[require.resolve(file)];
    require(file);
  }
  const physFile = path.join(dist, "physical-plan.js");
  delete globalThis.PHYSICAL_PLAN;
  delete globalThis.GEMINI_PHYSICAL_PLAN;
  if (fs.existsSync(physFile)) {
    delete require.cache[require.resolve(physFile)];
    require(physFile);
  }
  const seed = PlacementReview.revisedSeed(INITIAL_FLOORPLAN, REVIEWED_PLACEMENT);
  const logical = SharedFloorplan.create(FLOORPLAN_DATA, seed);
  const model = PhysicalLayout.create(FLOORPLAN_DATA, logical);
  const savedPhys = globalThis.PHYSICAL_PLAN || globalThis.GEMINI_PHYSICAL_PLAN;
  if (savedPhys && savedPhys.revision === FLOORPLAN_DATA.revision && savedPhys.masters && Object.keys(savedPhys.masters).length) {
    if (!model.restore(savedPhys.masters)) throw new Error("Saved physical-plan.js is incompatible with design.js");
  } else if (INITIAL_FLOORPLAN.physical) {
    if (!model.restore(INITIAL_FLOORPLAN.physical)) throw new Error("Saved initial-plan.js physical poses are incompatible");
  }
  return { dist, model };
}

function loadStateModel(workDir, statePath) {
  const { dist, model } = loadWorkspace(workDir);
  if (statePath && statePath !== "-" && fs.existsSync(statePath)) {
    const raw = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^\uFEFF/, ""));
    const masters = raw.masters || raw;
    if (!model.restore(masters)) {
      const cur = model.state();
      for (const [m, slots] of Object.entries(cur)) {
        if (!masters[m]) throw new Error("Missing master in state: " + m);
        for (const id of Object.keys(slots)) {
          const p = masters[m][id];
          if (!Array.isArray(p) || p.length !== 3 || !p.every(Number.isFinite) || !Number.isInteger(p[2]) || p[2] < 0 || p[2] > 7) {
            throw new Error(`Invalid pose for ${m} / ${id}: ${JSON.stringify(p)}`);
          }
        }
      }
      throw new Error("model.restore() failed");
    }
  }
  return { dist, model };
}

function moduleMetrics(model, masterName) {
  const sample = [...model.all.values()].find(n => n.master === masterName && n.children.length > 0 && !n.hard);
  if (!sample) throw new Error("Editable master not found: " + masterName);
  const ov = PhysicalLayout.overlapReport(sample);
  const blocks = sample.children.map(c => ({
    id: c.id,
    path: c.path,
    owner: PhysicalLayout.owner(c),
    master: c.master,
    kind: c.kind,
    x: c.x,
    y: c.y,
    w: c.w,
    h: c.h,
    orientation: c.orientation,
    nets: c.spec.nets || {},
    deviceNets: c.spec.deviceNets || c.spec.nets || {},
    mos: c.spec.mos || null,
    hard: Boolean(c.hard),
    isSub: c.children.length > 0 && !c.hard,
    copy: c.spec.copy || 1,
    finger: c.spec.finger || 1,
    note: c.spec.note || ""
  }));
  const physBlocks = blocks.filter(b => b.w > 0 && b.h > 0);
  const origItems = FLOORPLAN_DATA.cells[masterName].items;
  const dummies = PlacementReview.dummyDevices(origItems);
  const metrics = PlacementReview.metrics(physBlocks, dummies);

  const shorted = new Set(dummies.filter(d => d.status === "shorted").map(d => d.owner));
  const netPins = new Map();
  for (const b of physBlocks) {
    const sigs = new Set(Object.values(b.nets));
    if (shorted.has(b.owner)) sigs.delete((b.deviceNets || b.nets).PLUS ?? (b.deviceNets || b.nets).S);
    for (const net of sigs) {
      if (/^(?:0|GND|VSS|VDD|VSSA|VDDA|VDDD|VSSD|GNDA|GNDD|AVDD18|AVSS)!?$/i.test(net)) continue;
      if (!netPins.has(net)) netPins.set(net, []);
      netPins.get(net).push([b.x + b.w / 2, b.y + b.h / 2, b.owner]);
    }
  }
  const perNet = [];
  for (const [net, pts] of netPins.entries()) {
    if (pts.length < 2) continue;
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const hpwl = Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys);
    perNet.push({ net, pins: pts.length, hpwl: Math.round(hpwl * 100) / 100, owners: [...new Set(pts.map(p => p[2]))] });
  }
  perNet.sort((a, b) => b.hpwl - a.hpwl);

  const ownerGroups = new Map();
  for (const b of physBlocks) {
    if (!ownerGroups.has(b.owner)) ownerGroups.set(b.owner, []);
    ownerGroups.get(b.owner).push(b);
  }
  const centroids = {};
  for (const [own, list] of ownerGroups.entries()) {
    const cx = list.reduce((s, b) => s + b.x + b.w / 2, 0) / list.length;
    const cy = list.reduce((s, b) => s + b.y + b.h / 2, 0) / list.length;
    centroids[own] = {
      count: list.length,
      cx: Math.round(cx * 1000) / 1000,
      cy: Math.round(cy * 1000) / 1000,
      orientations: [...new Set(list.map(b => b.orientation))].sort((a, b) => a - b)
    };
  }

  // Always compute local unrotated bounding box from local child blocks so a submodule
  // instantiated rotated (R90/R270) in its parent never reports swapped w/h.
  let localOx = sample.ox;
  let localOy = sample.oy;
  let localW = sample.w;
  let localH = sample.h;
  if (physBlocks.length) {
    localOx = Math.min(...physBlocks.map(b => b.x));
    localOy = Math.min(...physBlocks.map(b => b.y));
    localW = Math.max(...physBlocks.map(b => b.x + b.w)) - localOx;
    localH = Math.max(...physBlocks.map(b => b.y + b.h)) - localOy;
  } else if (typeof model.localBox === "function") {
    const lb = model.localBox(sample);
    localOx = lb.x;
    localOy = lb.y;
    localW = lb.w;
    localH = lb.h;
  }

  return {
    master: masterName,
    samplePath: sample.path,
    pins: sample.def.pins || [],
    measuredLayout: FLOORPLAN_DATA.cells[masterName].layout || null,
    bbox: {
      ox: Math.round(localOx * 1000) / 1000,
      oy: Math.round(localOy * 1000) / 1000,
      w: Math.round(localW * 1000) / 1000,
      h: Math.round(localH * 1000) / 1000,
      area: Math.round(localW * localH * 100) / 100,
      aspect: Math.round((localW / Math.max(localH, 1e-6)) * 1000) / 1000
    },
    overlaps: ov.pairs.length,
    overlapPairs: ov.pairs.slice(0, 20),
    metrics,
    dummies,
    topNets: perNet.slice(0, 20),
    allNetsCount: perNet.length,
    centroids,
    blocks
  };
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = filePath + "." + process.pid + ".tmp";
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function cmdDumpBaseline(workDir, outPath) {
  const { model } = loadWorkspace(workDir);
  const payload = {
    revision: FLOORPLAN_DATA.revision,
    top: FLOORPLAN_DATA.top,
    masters: model.state()
  };
  writeAtomic(outPath, JSON.stringify(payload, null, 2));
  console.log(JSON.stringify({ out: path.resolve(outPath), masters: Object.keys(payload.masters).length }));
}

function cmdReport(workDir, statePath, masterName, outPath) {
  const { model } = loadStateModel(workDir, statePath);
  let output;
  if (!masterName || masterName === "--all") {
    const summary = {};
    for (const m of Object.keys(model.state())) {
      const rep = moduleMetrics(model, m);
      summary[m] = {
        w: rep.bbox.w,
        h: rep.bbox.h,
        area: rep.bbox.area,
        aspect: rep.bbox.aspect,
        overlaps: rep.overlaps,
        signalHpwl: rep.metrics.signalHpwl,
        signalNets: rep.metrics.signalNetCount,
        stdCells: rep.metrics.standardCells,
        stdRows: rep.metrics.standardCellRows,
        blocks: rep.blocks.length
      };
    }
    output = summary;
  } else {
    output = moduleMetrics(model, masterName);
  }
  const text = JSON.stringify(output, null, 2);
  if (outPath) writeAtomic(outPath, text);
  else console.log(text);
}

function cmdExport(workDir, statePath, outJsPath, notesPath, edition) {
  const { dist, model } = loadStateModel(workDir, statePath);
  const state = model.state();
  let totalOverlaps = 0;
  for (const m of Object.keys(state)) {
    const rep = moduleMetrics(model, m);
    if (rep.overlaps > 0) {
      totalOverlaps += rep.overlaps;
      console.error(`OVERLAP in ${m}: ${rep.overlaps}`, rep.overlapPairs.slice(0, 3));
    }
  }
  if (totalOverlaps > 0) {
    throw new Error(`Refusing to export: ${totalOverlaps} physical overlaps detected`);
  }
  const notes = notesPath && notesPath !== "-" && fs.existsSync(notesPath)
    ? JSON.parse(fs.readFileSync(notesPath, "utf8").replace(/^\uFEFF/, ""))
    : {};
  const planHash = computePlanHash(state);
  const payload = {
    revision: FLOORPLAN_DATA.revision,
    edition: edition || "physical-v1",
    planHash,
    top: FLOORPLAN_DATA.top,
    masters: state,
    notes
  };
  const target = outJsPath || path.join(dist, "physical-plan.js");
  const js = "globalThis.PHYSICAL_PLAN = " + JSON.stringify(payload, null, 1) + ";\n";
  writeAtomic(target, js);
  const topRep = moduleMetrics(model, FLOORPLAN_DATA.top);
  console.log(JSON.stringify({
    out: path.resolve(target),
    edition: payload.edition,
    planHash,
    top: FLOORPLAN_DATA.top,
    width: topRep.bbox.w,
    height: topRep.bbox.h,
    overlaps: 0
  }));
}

if (require.main === module) {
  const [, , workDir, cmd, ...args] = process.argv;
  if (!workDir || !cmd) {
    console.error("Usage: node engine.js WORK <dump-baseline OUT | report STATE [MASTER|--all] [OUT] | export STATE [OUT.js] [NOTES.json] [EDITION]>");
    process.exit(2);
  }
  if (cmd === "dump-baseline") cmdDumpBaseline(workDir, args[0]);
  else if (cmd === "report") cmdReport(workDir, args[0], args[1], args[2]);
  else if (cmd === "export") cmdExport(workDir, args[0], args[1], args[2], args[3]);
  else {
    console.error("Unknown command:", cmd);
    process.exit(2);
  }
}

module.exports = { loadWorkspace, loadStateModel, moduleMetrics, computePlanHash };
