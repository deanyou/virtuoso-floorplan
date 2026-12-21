use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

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
pub struct Metrics { pub area:f64, pub overlap_area:f64, pub hpwl:f64 }

pub fn metrics(plan:&Plan)->Metrics { let area=plan.instances.iter().map(|i|i.bbox.area()).sum(); let mut overlap=0.0; for i in 0..plan.instances.len(){for j in i+1..plan.instances.len(){overlap+=plan.instances[i].bbox.overlap(&plan.instances[j].bbox);}} let hpwl=plan.nets.iter().map(|n| { if n.points.is_empty(){0.0}else{let xs=n.points.iter().map(|p|p.x); let ys=n.points.iter().map(|p|p.y); let (minx,maxx)=(xs.clone().fold(f64::INFINITY,f64::min),xs.fold(f64::NEG_INFINITY,f64::max)); let (miny,maxy)=(ys.clone().fold(f64::INFINITY,f64::min),ys.fold(f64::NEG_INFINITY,f64::max)); maxx-minx+maxy-miny }}).sum(); Metrics{area,overlap_area:overlap,hpwl} }
pub fn canonical_hash(plan:&Plan)->String { let mut p=plan.clone(); p.instances.sort_by(|a,b|a.name.cmp(&b.name)); p.nets.sort_by(|a,b|a.name.cmp(&b.name)); let bytes=serde_json::to_vec(&p).expect("plan serializable"); format!("sha256:{}", hex_encode(&Sha256::digest(bytes))) }
fn hex_encode(bytes:&[u8])->String { bytes.iter().map(|b|format!("{:02x}",b)).collect() }
