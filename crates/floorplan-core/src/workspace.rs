use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
type Box4 = [f64; 4];
#[derive(Deserialize, PartialEq)]
struct Wire {
    layer: String,
    rect: Box4,
    width: f64,
    role: String,
    ends: Vec<[f64; 2]>,
}
#[derive(Deserialize, PartialEq)]
struct Via {
    x: f64,
    y: f64,
    size: f64,
    layers: Vec<String>,
}
#[derive(Deserialize, PartialEq)]
struct Net {
    net: String,
    top: usize,
    wires: Vec<Wire>,
    vias: Vec<Via>,
    ports: Vec<[f64; 2]>,
    boxes: Vec<Box4>,
}
#[derive(Deserialize)]
struct Metal {
    layer: String,
    net: String,
    rect: Box4,
    role: String,
    source: String,
}
#[derive(Deserialize)]
pub struct Audit {
    tol: f64,
    bounds: Box4,
    nets: Vec<Net>,
    metals: Vec<Metal>,
}
fn inside(r: Box4, x: f64, y: f64, p: f64) -> bool {
    x >= r[0] - p && y >= r[1] - p && x <= r[2] + p && y <= r[3] + p
}
fn gap(a: Box4, b: Box4) -> (f64, f64) {
    (
        (a[0] - b[2]).max(b[0] - a[2]),
        (a[1] - b[3]).max(b[1] - a[3]),
    )
}
fn root(p: &mut [usize], mut i: usize) -> usize {
    while p[i] != i {
        p[i] = p[p[i]];
        i = p[i]
    }
    i
}
fn join(p: &mut [usize], i: usize, j: usize) {
    let a = root(p, i);
    p[a] = root(p, j)
}
#[derive(Default)]
pub struct NetCache {
    entries: std::collections::HashMap<(String, [u64; 4], u64), (Net, NetResult)>,
}
struct NetResult {
    opens: usize,
    drops: usize,
    findings: Vec<Value>,
}
fn check_net(n: &Net, tol: f64, bounds: Box4) -> NetResult {
    let (mut opens, mut drops, mut findings) = (0, 0, Vec::new());
    let w = &n.wires;
    let base = w.len();
    let mut p: Vec<_> = (0..base + n.vias.len()).collect();
    // Layer-local sweep. Keep equality at the connectivity tolerance.
    let mut order: Vec<_> = (0..base).collect();
    order.sort_unstable_by(|&i, &j| {
        w[i].layer
            .cmp(&w[j].layer)
            .then_with(|| w[i].rect[0].total_cmp(&w[j].rect[0]))
    });
    let mut active: Vec<usize> = Vec::new();
    let limit = tol + 0.001;
    for i in order {
        let s = &w[i];
        active.retain(|&j| w[j].layer == s.layer && s.rect[0] - w[j].rect[2] <= limit);
        for &j in &active {
            let (x, y) = gap(s.rect, w[j].rect);
            if x.max(0.).hypot(y.max(0.)) <= limit {
                join(&mut p, i, j)
            }
        }
        active.push(i);
    }
    for (i, v) in n.vias.iter().enumerate() {
        for (j, s) in w.iter().enumerate() {
            if v.layers.contains(&s.layer) && inside(s.rect, v.x, v.y, v.size * 0.5 + tol + 0.05) {
                join(&mut p, base + i, j)
            }
        }
        for (j, u) in n.vias[..i].iter().enumerate() {
            if v.layers.iter().any(|l| u.layers.contains(l))
                && (v.x - u.x).hypot(v.y - u.y) <= v.size.max(u.size) * 0.5 + 0.15
            {
                join(&mut p, base + i, base + j)
            }
        }
    }
    // Descendant geometry may bridge top wires but isolated child-only islands are out of scope.
    let islands = (0..n.top)
        .map(|i| root(&mut p, i))
        .collect::<HashSet<_>>()
        .len();
    if islands > 1 {
        opens += 1;
        if findings.len() < 100 {
            findings
                .push(json!({"type":"open_net","net":n.net,"islands":islands,"wireCount":n.top}))
        }
    }
    for (i, s) in w[..n.top].iter().enumerate() {
        for &[x, y] in &s.ends {
            if n.vias.iter().any(|v| {
                v.layers.contains(&s.layer)
                    && (v.x - x).hypot(v.y - y) <= s.width.max(v.size) * 0.75 + 0.15
            }) || n
                .ports
                .iter()
                .any(|[u, v]| (u - x).hypot(v - y) <= s.width * 0.75 + 0.25)
                || w.iter().enumerate().any(|(j, t)| {
                    j != i
                        && s.layer == t.layer
                        && inside(t.rect, x, y, if j < n.top { 0.12 } else { 0.3 })
                })
                || (!inside(bounds, x, y, 0.) && s.role.contains("dig"))
                || n.boxes.iter().any(|r| inside(*r, x, y, 0.8))
            {
                continue;
            }
            drops += 1;
            if findings.len() < 100 {
                findings
                    .push(json!({"type":"floating_drop","net":n.net,"layer":s.layer,"x":x,"y":y}))
            }
        }
    }

    NetResult {
        opens,
        drops,
        findings,
    }
}
pub fn audit(a: Audit) -> Value {
    cached(a, &mut NetCache::default())
}
pub fn cached(a: Audit, cache: &mut NetCache) -> Value {
    let mut findings = Vec::new();
    let mut plates = 0;
    let mut opens = 0;
    let mut drops = 0;
    for (i, m) in a
        .metals
        .iter()
        .enumerate()
        .filter(|(_, m)| m.role == "device_plate")
    {
        for (j, b) in a.metals.iter().enumerate() {
            if (b.role == "device_plate" && j <= i)
                || m.net == b.net
                || m.layer != b.layer
                || (m.source == b.source
                    && (m.net.ends_with("/IMPORTED") || b.net.ends_with("/IMPORTED")))
            {
                continue;
            }
            let (dx, dy) = gap(m.rect, b.rect);
            let depth = (m.rect[2].min(b.rect[2]) - m.rect[0].max(b.rect[0]))
                .min(m.rect[3].min(b.rect[3]) - m.rect[1].max(b.rect[1]));
            if dx < 0. && dy < 0. && depth > a.tol {
                plates += 1;
                if findings.len() < 100 {
                    findings.push(json!({"type":"device_plate_short","layer":m.layer,"srcA":m.source,"srcB":b.source,"netA":m.net,"netB":b.net,"overlap":(depth*1000.).round()/1000.}))
                }
            }
        }
    }
    let mut hits = 0;
    for n in a.nets {
        let key = (n.net.clone(), a.bounds.map(f64::to_bits), a.tol.to_bits());
        if cache.entries.len() >= 512 && !cache.entries.contains_key(&key) {
            cache.entries.clear();
        }
        let result = if let Some((_, result)) = cache.entries.get(&key).filter(|(old, _)| old == &n)
        {
            hits += 1;
            result
        } else {
            let row = check_net(&n, a.tol, a.bounds);
            cache.entries.remove(&key);
            &cache.entries.entry(key).or_insert_with(|| (n, row)).1
        };
        opens += result.opens;
        drops += result.drops;
        findings.extend(result.findings.iter().take(100 - findings.len()).cloned());
    }
    json!({"schema":"workspace-evidence-v1","net_hits":hits,"plates":plates,"opens":opens,"drops":drops,"findings":findings})
}

impl Audit {
    pub fn valid(&self) -> bool {
        self.nets.iter().all(|n| n.top <= n.wires.len())
    }
}
