mod workspace;
use floorplan_core::{canonical_hash, check_routing, metrics, Plan, RoutingInput};
use std::io::{self, Read};
fn worker() -> io::Result<()> {
    use std::io::{BufRead, Write};
    let mut out = io::stdout().lock();
    let mut cache = workspace::NetCache::default();
    let mut frames = workspace::Frames::default();
    for line in io::stdin().lock().lines() {
        let request = serde_json::from_str::<serde_json::Value>(&line?);
        if request
            .as_ref()
            .is_ok_and(|v| v["schema"] == "workspace-frame-v1")
        {
            let reply = frames
                .apply(request.unwrap(), &mut cache)
                .unwrap_or_else(|| serde_json::json!({"resync":true}));
            writeln!(out, "{}", reply)?;
            out.flush()?;
            continue;
        }
        let reuse = request.as_ref().is_ok_and(|v| v["reuseNets"] == true);
        let result = request
            .ok()
            .filter(|v| v["schema"] == "workspace-routing-v1")
            .and_then(|v| serde_json::from_value::<workspace::Audit>(v).ok())
            .filter(|a| a.valid())
            .map(|a| {
                if reuse {
                    workspace::cached(a, &mut cache)
                } else {
                    workspace::audit(a)
                }
            })
            .unwrap_or_else(|| serde_json::json!({"error":"invalid workspace request"}));
        writeln!(out, "{}", result)?;
        out.flush()?;
    }
    Ok(())
}
fn main() {
    if std::env::args().nth(1).as_deref() == Some("--workspace-worker") {
        worker().expect("workspace stream");
        return;
    }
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
