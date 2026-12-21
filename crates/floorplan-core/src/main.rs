mod workspace;
use floorplan_core::{canonical_hash, check_routing, metrics, Plan, RoutingInput};
use std::io::{self, Read};
fn main() {
    let mut s = String::new();
    io::stdin().read_to_string(&mut s).expect("stdin");
    let v: serde_json::Value = serde_json::from_str(&s).expect("JSON");
    if v["schema"] == "workspace-routing-v1" {
        println!(
            "{}",
            workspace::audit(serde_json::from_value(v).expect("workspace"))
        );
        return;
    }
    if v.get("schema").and_then(|x| x.as_str()) == Some("routing-input-v1") {
        let i: RoutingInput = serde_json::from_value(v).expect("routing input");
        println!(
            "{}",
            serde_json::to_string_pretty(&check_routing(&i)).unwrap()
        );
    } else {
        let p: Plan = serde_json::from_value(v).expect("layout-plan-v1 JSON");
        let out = serde_json::json!({"schema":"evidence-v1","plan_hash":canonical_hash(&p),"metrics":metrics(&p)});
        println!("{}", serde_json::to_string_pretty(&out).unwrap());
    }
}
