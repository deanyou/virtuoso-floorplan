"use strict";
const fs=require("node:fs");

// Use CDP to identify this browser's processes only. Chromium may run
// inside a PID namespace or /proc may be restricted. Preserve missing data.
function read(file) {
  try {return fs.readFileSync(file,"utf8").trim();}
  catch {return null;}
}

function affinityFromStatus(status) {
  return status?.match(/^Cpus_allowed_list:[ 	]*([0-9,-]+)[ 	]*$/m)?.[1]??null;
}
function sample(thread) {
  const fields=read(thread.path+"/schedstat")?.split(/\s+/).map(Number);
  return fields?.length===3 && fields.every(Number.isSafeInteger) ? fields : null;
}

function delta(before,after) {
  if(!before || !after || after.some((n,i)=>n<before[i]))return null;
  return {cpuMs:(after[0]-before[0])/1e6,waitMs:(after[1]-before[1])/1e6,
    slices:after[2]-before[2]};
}

async function scheduler(browser) {
  const cdp=await browser.newBrowserCDPSession();
  let processes;
  try {processes=(await cdp.send("SystemInfo.getProcessInfo")).processInfo;}
  finally {await cdp.detach();}
  const threads=[{role:"driver",path:"/proc/thread-self"}];
  for(const {type,id} of processes) {
    const role=type.toLowerCase();
    if(!["browser","renderer","gpu"].includes(role))continue;
    const root="/proc/"+id+"/task";
    let tids;
    try {tids=fs.readdirSync(root);}
    catch {continue;}
    for(const tid of tids) {
      const path=root+"/"+tid;
      const name=read(path+"/comm");
      if(Number(tid)===id)threads.push({role,path});
      else if(name==="Compositor" || name==="VizCompositorTh")
        threads.push({role:role+"/"+name,path});
    }
  }
  return {
    roles:threads.map(t=>t.role),
    affinity:threads.map(t=>affinityFromStatus(read(t.path+"/status"))),
    sample:()=>threads.map(sample),
    diff:(a,b)=>a.map((v,i)=>delta(v,b[i]))
  };
}
module.exports={scheduler,delta,affinityFromStatus};
