use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "UPPERCASE")]
pub enum Orientation { R0, R90, R180, R270, MX, MY, MXR90, MYR90 }

impl Default for Orientation { fn default() -> Self { Orientation::R0 } }
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Point { pub x: f64, pub y: f64 }
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Size { pub width: f64, pub height: f64 }
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Rect { pub x: f64, pub y: f64, pub width: f64, pub height: f64 }
fn db(v:f64)->i64 { (v*1_000_000.0).round() as i64 }
fn overlap_db(a:&Rect,b:&Rect)->(i128,bool) { let dx=(db(a.right()).min(db(b.right()))-db(a.x).max(db(b.x))).max(0); let dy=(db(a.top()).min(db(b.top()))-db(a.y).max(db(b.y))).max(0); let area=(dx as i128)*(dy as i128); (area, area>0) }

impl Rect {
    pub fn right(&self)->f64 { self.x+self.width }
    pub fn top(&self)->f64 { self.y+self.height }
    pub fn area(&self)->f64 { self.width.max(0.0)*self.height.max(0.0) }
    pub fn overlap(&self, other:&Rect)->f64 { (self.right().min(other.right())-self.x.max(other.x)).max(0.0)*(self.top().min(other.top())-self.y.max(other.y)).max(0.0) }
    pub fn spacing(&self, other:&Rect)->f64 { let dx=(other.x-self.right()).max(self.x-other.right()).max(0.0); let dy=(other.y-self.top()).max(self.y-other.top()).max(0.0); (dx*dx+dy*dy).sqrt() }
}

pub fn transform_point(p: Point, size: Size, orientation: Orientation) -> Point {
    match orientation { Orientation::R0 => p, Orientation::R90 => Point{x:size.height-p.y,y:p.x}, Orientation::R180 => Point{x:size.width-p.x,y:size.height-p.y}, Orientation::R270 => Point{x:p.y,y:size.width-p.x}, Orientation::MX => Point{x:p.x,y:size.height-p.y}, Orientation::MY => Point{x:size.width-p.x,y:p.y}, Orientation::MXR90 => Point{x:size.height-p.y,y:size.width-p.x}, Orientation::MYR90 => Point{x:p.y,y:p.x} }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Instance { pub name:String, pub bbox:Rect, #[serde(default)] pub orientation:Orientation }
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Net { pub name:String, pub points:Vec<Point> }
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Plan { pub schema:String, pub instances:Vec<Instance>, #[serde(default)] pub nets:Vec<Net> }
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Metrics { pub area:f64, pub overlap_area:f64, pub hpwl:f64, pub invalid_geometry:Vec<String>, pub overlap_pairs:usize, pub algorithm:String, pub estimated_candidates:usize, pub actual_candidates:usize }

pub fn invalid_geometry(plan:&Plan)->Vec<String> { let mut out=Vec::new(); for i in &plan.instances { let b=&i.bbox; if ![b.x,b.y,b.width,b.height].iter().all(|v|v.is_finite()) || b.width<0.0 || b.height<0.0 { out.push(format!("instance:{}",i.name)); } } for n in &plan.nets { for p in &n.points { if !p.x.is_finite() || !p.y.is_finite() { out.push(format!("net:{}",n.name)); break; } } } out.sort(); out }
fn sweep_index(plan:&Plan)->(f64,usize,usize) { let mut order:Vec<usize>=(0..plan.instances.len()).collect(); order.sort_by(|a,b| plan.instances[*a].bbox.x.partial_cmp(&plan.instances[*b].bbox.x).unwrap_or(std::cmp::Ordering::Equal)); let mut active:Vec<usize>=Vec::new(); let mut seen=std::collections::HashSet::new(); let mut area=0.0;let mut pairs=0;let mut candidates=0; for &idx in &order { let x=plan.instances[idx].bbox.x; active.retain(|j| plan.instances[*j].bbox.right()>=x); for &j in &active { let (i,k)=(idx.min(j),idx.max(j)); if seen.insert((i,k)){candidates+=1;let (a,pos)=overlap_db(&plan.instances[i].bbox,&plan.instances[k].bbox);if pos{area+=(a as f64)/1_000_000_000_000.0;pairs+=1;}} } active.push(idx); } (area,pairs,candidates) }
fn overlap_index(plan:&Plan)->(f64,usize,&'static str,usize,usize) { let n=plan.instances.len(); if n<2{return (0.0,0,"grid",0,0)} let minx=plan.instances.iter().map(|i|i.bbox.x).fold(f64::INFINITY,f64::min); let maxx=plan.instances.iter().map(|i|i.bbox.right()).fold(f64::NEG_INFINITY,f64::max); let miny=plan.instances.iter().map(|i|i.bbox.y).fold(f64::INFINITY,f64::min); let maxy=plan.instances.iter().map(|i|i.bbox.top()).fold(f64::NEG_INFINITY,f64::max); let extent=(maxx-minx).max(1e-9)*(maxy-miny).max(1e-9); let occupied=plan.instances.iter().map(|i|i.bbox.area()).sum::<f64>(); let density=(occupied/extent).min(1.0); let threshold=std::env::var("FLOORPLAN_DENSITY_THRESHOLD").ok().and_then(|v|v.parse::<f64>().ok()).filter(|v|v.is_finite()&&*v>=0.05&&*v<=0.5).unwrap_or(0.15); let mut avg=plan.instances.iter().map(|i|i.bbox.width.max(i.bbox.height)).sum::<f64>()/(n as f64); if density>0.5 { avg*=0.5; } else if density<threshold { avg*=1.5; } let estimated_grid=(n as f64)*(1.0+(occupied/(avg*avg).max(1e-9))); let estimated_sweep=(n as f64)*(n as f64)*density.max(0.01);  if estimated_grid > estimated_sweep*1.2 { let (a,p,c)=sweep_index(plan); return (a,p,"sweep",(estimated_sweep as usize),c); } let cell=avg.max(1e-9); let mut grid:HashMap<(i64,i64),Vec<usize>>=HashMap::new(); for (idx,i) in plan.instances.iter().enumerate(){let b=&i.bbox;let x0=(b.x/cell).floor() as i64-1;let x1=(b.right()/cell).floor() as i64+1;let y0=(b.y/cell).floor() as i64-1;let y1=(b.top()/cell).floor() as i64+1;for x in x0..=x1{for y in y0..=y1{grid.entry((x,y)).or_default().push(idx);}}} let mut seen=std::collections::HashSet::new();let mut area=0.0;let mut pairs=0;let mut candidates=0;for ids in grid.values(){for a in 0..ids.len(){for b in a+1..ids.len(){let i=ids[a].min(ids[b]);let j=ids[a].max(ids[b]);if seen.insert((i,j)){candidates+=1;let(o,pos)=overlap_db(&plan.instances[i].bbox,&plan.instances[j].bbox);if pos{area+=(o as f64)/1_000_000_000_000.0;pairs+=1;}}}}}(area,pairs,if estimated_grid>n as f64*100.0{"hybrid-grid"}else{"grid"},estimated_grid as usize,candidates) }
pub fn metrics(plan:&Plan)->Metrics { let area=plan.instances.iter().map(|i|i.bbox.area()).sum(); let (overlap,pairs,algorithm,estimated_candidates,actual_candidates)=overlap_index(plan); let hpwl=plan.nets.iter().map(|n| { if n.points.is_empty(){0.0}else{let xs=n.points.iter().map(|p|p.x); let ys=n.points.iter().map(|p|p.y); let (minx,maxx)=(xs.clone().fold(f64::INFINITY,f64::min),xs.fold(f64::NEG_INFINITY,f64::max)); let (miny,maxy)=(ys.clone().fold(f64::INFINITY,f64::min),ys.fold(f64::NEG_INFINITY,f64::max)); maxx-minx+maxy-miny }}).sum(); Metrics{area,overlap_area:overlap,hpwl,invalid_geometry:invalid_geometry(plan),overlap_pairs:pairs,algorithm:algorithm.to_string(),estimated_candidates,actual_candidates} }
pub fn canonical_bytes(plan:&Plan)->Vec<u8> { let mut ins=plan.instances.clone(); if !ins.windows(2).all(|w| w[0].name <= w[1].name) { ins.sort_by(|a,b|a.name.cmp(&b.name)); } let mut nets=plan.nets.clone(); if !nets.windows(2).all(|w| w[0].name <= w[1].name) { nets.sort_by(|a,b|a.name.cmp(&b.name)); } let mut s=format!("schema={};",plan.schema); for i in ins { let b=i.bbox; s.push_str("i|"); s.push_str(&i.name); s.push('|'); for v in [b.x,b.y,b.width,b.height] { s.push_str(&((v*1_000_000.0).round() as i64).to_string()); s.push('|'); } s.push_str(&format!("{:?};",i.orientation)); } for n in nets { s.push_str(&format!("n|{}|",n.name)); for p in n.points { s.push_str(&((p.x*1_000_000.0).round() as i64).to_string()); s.push(','); s.push_str(&((p.y*1_000_000.0).round() as i64).to_string()); s.push(';'); } } s.into_bytes() }
pub fn canonical_hash(plan:&Plan)->String { format!("sha256:{}", hex_encode(&Sha256::digest(canonical_bytes(plan)))) }
fn hex_encode(bytes:&[u8])->String { bytes.iter().map(|b|format!("{:02x}",b)).collect() }

#[derive(Debug,Clone,Serialize,Deserialize)] pub struct Metal { pub layer:String, pub net:String, pub bbox:Rect, pub width:f64, #[serde(default)] pub hierarchy:String }
#[derive(Debug,Clone,Serialize,Deserialize)] pub struct Via { pub layer:String, pub net:String, pub bbox:Rect }
#[derive(Debug,Clone,Serialize,Deserialize)] pub struct RoutingRules { #[serde(default)] pub min_width:HashMap<String,f64>, #[serde(default)] pub min_spacing:HashMap<String,f64>, #[serde(default)] pub via_enclosure:HashMap<String,f64> }
#[derive(Debug,Clone,Serialize,Deserialize)] pub struct ConnectivityEdge { pub net:String, pub a:String, pub b:String }
#[derive(Debug,Clone,Serialize,Deserialize)] pub struct RoutingInput { pub schema:String, pub metals:Vec<Metal>, #[serde(default)] pub vias:Vec<Via>, #[serde(default)] pub expected_nets:Vec<String>, #[serde(default)] pub edges:Vec<ConnectivityEdge>, pub rules:RoutingRules }
#[derive(Debug,Clone,Serialize,Deserialize)] pub struct RoutingFinding { pub kind:String, pub layer:String, pub net:String, pub other_net:Option<String> }
#[derive(Debug,Clone,Serialize,Deserialize)] pub struct RoutingReport { pub schema:String, pub findings:Vec<RoutingFinding>, pub checked_metals:usize }
pub fn check_routing(input:&RoutingInput)->RoutingReport {
 let mut f=Vec::new();
 for m in &input.metals { if let Some(min)=input.rules.min_width.get(&m.layer) { if m.width<*min { f.push(RoutingFinding{kind:"min_width".into(),layer:m.layer.clone(),net:m.net.clone(),other_net:None}); } } }
 for i in 0..input.metals.len(){ for j in i+1..input.metals.len(){ let a=&input.metals[i]; let b=&input.metals[j]; if a.layer==b.layer && a.net!=b.net { if a.bbox.overlap(&b.bbox)>0.0 { f.push(RoutingFinding{kind:if a.hierarchy!=b.hierarchy{"hierarchy_short".into()}else{"short".into()},layer:a.layer.clone(),net:a.net.clone(),other_net:Some(b.net.clone())}); } else if let Some(min)=input.rules.min_spacing.get(&a.layer) { if a.bbox.spacing(&b.bbox)<*min { f.push(RoutingFinding{kind:"spacing".into(),layer:a.layer.clone(),net:a.net.clone(),other_net:Some(b.net.clone())}); } } } } }
 for net in &input.expected_nets { if !input.metals.iter().any(|m|&m.net==net) { f.push(RoutingFinding{kind:"open_net".into(),layer:"".into(),net:net.clone(),other_net:None}); } let nodes:Vec<String>=input.metals.iter().filter(|m|&m.net==net).map(|m|m.hierarchy.clone()).collect(); if nodes.len()>1 { let mut reached=std::collections::HashSet::new(); reached.insert(nodes[0].clone()); loop { let before=reached.len(); for e in &input.edges { if &e.net==net && (reached.contains(&e.a)||reached.contains(&e.b)){reached.insert(e.a.clone());reached.insert(e.b.clone());} } if reached.len()==before{break;} } if reached.len()<nodes.len(){f.push(RoutingFinding{kind:"floating_drop".into(),layer:"".into(),net:net.clone(),other_net:None});} } }
 for v in &input.vias {
    let Some(encl) = input.rules.via_enclosure.get(&v.layer) else {continue};
    let covers = |m:&Metal| m.net==v.net && m.bbox.x<=v.bbox.x-encl &&
        m.bbox.y<=v.bbox.y-encl && m.bbox.right()>=v.bbox.right()+encl &&
        m.bbox.top()>=v.bbox.top()+encl;
    let covered = match v.layer.strip_prefix("VIA") {
        Some(ids) if ids.len()==2 && ids.bytes().all(|c|c.is_ascii_digit()) =>
            ids.chars().all(|id| input.metals.iter().any(|m|m.layer==format!("M{id}") && covers(m))),
        _ => input.metals.iter().any(covers),
    };
    if !covered {f.push(RoutingFinding{kind:"via_enclosure".into(),layer:v.layer.clone(),net:v.net.clone(),other_net:None});}
 }
 RoutingReport{schema:"routing-evidence-v1".into(),findings:f,checked_metals:input.metals.len()}
}
