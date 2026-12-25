use floorplan_core::*;
use std::time::Instant;
fn main() { let p=Plan{schema:"layout-plan-v1".into(),instances:(0..10_000).map(|i|Instance{name:format!("i{i}"),bbox:Rect{x:i as f64,y:0.0,width:1.0,height:1.0},orientation:Orientation::R0}).collect(),nets:vec![]}; let start=Instant::now(); let mut sink=String::new(); for _ in 0..100 { sink=canonical_hash(&p); } println!("iterations=100 instances=10000 elapsed_ms={} hash_len={}",start.elapsed().as_millis(),sink.len()); }
