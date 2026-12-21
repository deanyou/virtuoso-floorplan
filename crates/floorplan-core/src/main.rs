use std::io::{self, Read};
use floorplan_core::{Plan,metrics,canonical_hash};
fn main(){let mut s=String::new();io::stdin().read_to_string(&mut s).expect("stdin");let p:Plan=serde_json::from_str(&s).expect("layout-plan-v1 JSON");let out=serde_json::json!({"schema":"evidence-v1","plan_hash":canonical_hash(&p),"metrics":metrics(&p)});println!("{}",serde_json::to_string_pretty(&out).unwrap());}
