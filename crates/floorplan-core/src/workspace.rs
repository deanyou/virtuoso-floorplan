use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::rc::Rc;
type Box4 = [f64; 4];
#[derive(Deserialize, PartialEq)]
struct Wire {
    layer: String,
    rect: Box4,
    width: f64,
    role: String,
    ends: Vec<[f64; 2]>,
}
#[derive(Deserialize, PartialEq, Clone)]
struct Via {
    x: f64,
    y: f64,
    size: f64,
    layers: Vec<String>,
}
#[derive(Deserialize, PartialEq, Clone)]
struct Net {
    net: String,
    top: usize,
    #[serde(deserialize_with = "wire_list")]
    wires: Vec<Rc<Wire>>,
    vias: Vec<Via>,
    ports: Vec<[f64; 2]>,
    boxes: Vec<Box4>,
}
// Preserve the original array decoder without buffering a serde_json::Value.
// Uniform top-level segments carry one shared style and just their endpoints.
fn wire_list<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Rc<Wire>>, D::Error> {
    use serde::de::{self, MapAccess, SeqAccess, Visitor};
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Segments {
        layer: String,
        role: String,
        width: f64,
        xy: Vec<[f64; 4]>,
    }
    struct Wires;
    impl<'de> Visitor<'de> for Wires {
        type Value = Vec<Rc<Wire>>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("wire array or uniform segments")
        }
        fn visit_seq<A: SeqAccess<'de>>(self, seq: A) -> Result<Self::Value, A::Error> {
            Vec::deserialize(de::value::SeqAccessDeserializer::new(seq))
        }
        fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
            let s = Segments::deserialize(de::value::MapAccessDeserializer::new(map))?;
            if !s.width.is_finite() || s.width <= 0.0 {
                return Err(de::Error::custom("invalid segment width"));
            }
            let h = s.width * 0.5;
            let mut rows = Vec::with_capacity(s.xy.len());
            for [x, y, u, v] in s.xy {
                let rect = [x.min(u) - h, y.min(v) - h, x.max(u) + h, y.max(v) + h];
                if !rect.iter().all(|v| v.is_finite()) {
                    return Err(de::Error::custom("invalid segment bounds"));
                }
                rows.push(Rc::new(Wire {
                    layer: s.layer.clone(),
                    role: s.role.clone(),
                    width: s.width,
                    rect,
                    ends: vec![[x, y], [u, v]],
                }));
            }
            Ok(rows)
        }
    }
    d.deserialize_any(Wires)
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
    pub schema: String,
    #[serde(default, rename = "reuseNets")]
    pub reuse_nets: bool,
    seq: Option<u64>,
    base: Option<u64>,
    order: Option<Vec<Value>>,
    tol: f64,
    bounds: Box4,
    nets: Vec<Rc<Net>>,
    metals: Vec<Metal>,
    #[serde(default)]
    graph_stats: bool,
    cut_groups: Option<Vec<CutGroup>>,
}
#[derive(Deserialize)]
struct CutGroup {
    vtype: String,
    spacing: f64,
    size: f64,
    items: Vec<Cut>,
}

#[derive(Deserialize)]
struct Cut {
    x: f64,
    y: f64,
    size: Option<f64>,
    net: String,
    source: String,
}

fn via_spacing(groups: &[CutGroup], tol: f64) -> Value {
    let (mut count, mut imported, mut findings) = (0usize, 0usize, Vec::new());
    for group in groups {
        let mut cuts: Vec<_> = group
            .items
            .iter()
            .map(|v| {
                let h = v.size.unwrap_or(group.size) / 2.;
                (v, [v.x - h, v.y - h, v.x + h, v.y + h])
            })
            .collect();
        // Keep the JS group/center order for evidence. Index actual edges
        // separately, since a later, larger cut can extend past a small one.
        cuts.sort_by(|a, b| a.0.x.partial_cmp(&b.0.x).unwrap());
        let d = wide_axis(cuts.iter().map(|(v, _)| [v.x, v.y]));
        let mut order: Vec<_> = (0..cuts.len()).collect();
        order.sort_unstable_by(|&i, &j| cuts[i].1[d].total_cmp(&cuts[j].1[d]));
        let mut end = f64::NEG_INFINITY;
        let ends: Vec<_> = order
            .iter()
            .map(|&j| {
                end = end.max(cuts[j].1[d + 2]);
                end
            })
            .collect();
        let mut candidates = Vec::new();
        let limit = (group.spacing - tol).max(0.);
        for (i, &(a, ra)) in cuts.iter().enumerate() {
            let lo = ends.partition_point(|&end| ra[d] - end > limit);
            let hi = order.partition_point(|&j| cuts[j].1[d] - ra[d + 2] <= limit);
            candidates.clear();
            candidates.extend(order[lo.min(hi)..hi].iter().copied().filter(|&j| j > i));
            if findings.len() < 100 {
                candidates.sort_unstable();
            }
            for &j in &candidates {
                let (b, rb) = cuts[j];
                let (dx, dy) = gap(ra, rb);
                let g = if dx <= 0. && dy <= 0. {
                    -(ra[2].min(rb[2]) - ra[0].max(rb[0])).min(ra[3].min(rb[3]) - ra[1].max(rb[1]))
                } else {
                    let x = dx.max(0.);
                    let y = dy.max(0.);
                    let max = x.max(y);
                    let ratio = x.min(y) / max;
                    max * (1. + ratio * ratio).sqrt()
                };
                if g + tol >= group.spacing {
                    continue;
                }
                if a.source == b.source
                    && (a.net.ends_with("/IMPORTED") || b.net.ends_with("/IMPORTED"))
                {
                    imported += 1;
                    continue;
                }
                count += 1;
                if findings.len() < 100 {
                    let scaled = g * 1000.;
                    let rounded = scaled.floor() + f64::from(scaled - scaled.floor() >= 0.5);
                    findings.push(json!({"type":"via_spacing","vtype":group.vtype,
                        "netA":a.net,"netB":b.net,"srcA":a.source,"srcB":b.source,
                        "gap":rounded/1000.,"minSpacing":group.spacing}));
                }
            }
        }
    }
    json!({"count":count,"imported":imported,"findings":findings})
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
type NetRows = std::collections::HashMap<(String, [u64; 4], u64), (Rc<Net>, NetResult)>;

#[derive(Default)]
pub struct NetCache {
    entries: NetRows,
    baseline: NetRows,
}
#[derive(Clone, Serialize, Deserialize)]
struct NetResult {
    graph: WireGraph,
    opens: usize,
    drops: usize,
    findings: Vec<Value>,
}
// Sorted interval starts and prefix maximum ends bound point queries.
// The final predicate retains the original layer and padding semantics.
#[derive(Clone, Serialize, Deserialize)]
struct WireIndex {
    order: Vec<usize>,
    end: Vec<f64>,
}
impl WireIndex {
    fn new(w: &[Rc<Wire>]) -> Self {
        let mut order: Vec<_> = (0..w.len()).collect();
        order.sort_unstable_by(|&i, &j| w[i].rect[0].total_cmp(&w[j].rect[0]));
        let mut max = f64::NEG_INFINITY;
        let end = order
            .iter()
            .map(|&i| {
                max = max.max(w[i].rect[2]);
                max
            })
            .collect();
        Self { order, end }
    }
    fn query<'a>(&'a self, w: &[Rc<Wire>], x: f64, pad: f64) -> &'a [usize] {
        let lo = self.end.partition_point(|&end| end + pad < x);
        let hi = self.order.partition_point(|&i| w[i].rect[0] - pad <= x);
        &self.order[lo.min(hi)..hi]
    }
}

// Use the wider axis so vertical via arrays prune just like horizontal ones.
fn wide_axis(points: impl Iterator<Item = [f64; 2]>) -> usize {
    let mut lo = [f64::INFINITY; 2];
    let mut hi = [f64::NEG_INFINITY; 2];
    for p in points {
        for d in 0..2 {
            lo[d] = lo[d].min(p[d]);
            hi[d] = hi[d].max(p[d]);
        }
    }
    usize::from(hi[1] - lo[1] > hi[0] - lo[0])
}

#[derive(Clone, Serialize, Deserialize)]
struct ViaIndex {
    axis: usize,
    order: Vec<usize>,
    max_size: f64,
}
impl ViaIndex {
    fn new(vias: &[Via]) -> Self {
        let axis = wide_axis(vias.iter().map(|v| [v.x, v.y]));
        let mut order: Vec<_> = (0..vias.len()).collect();
        order.sort_unstable_by(|&i, &j| {
            let coord = |v: &Via| [v.x, v.y][axis];
            coord(&vias[i]).total_cmp(&coord(&vias[j]))
        });
        let max_size = vias.iter().fold(0.0_f64, |s, v| s.max(v.size));
        Self {
            axis,
            order,
            max_size,
        }
    }

    fn near(&self, vias: &[Via], x: f64, y: f64, radius: f64) -> &[usize] {
        let center = [x, y][self.axis];
        // Compare differences directly, as in the exact Euclidean test.
        let delta = |i: usize| [vias[i].x, vias[i].y][self.axis] - center;
        let lo = self.order.partition_point(|&i| delta(i) < -radius);
        let hi = self.order.partition_point(|&i| delta(i) <= radius);
        &self.order[lo.min(hi)..hi]
    }
}

#[derive(Default)]
struct MetalLayer {
    axis: usize,
    order: Vec<usize>,
    ends: Vec<f64>,
}

fn plate_layers(metals: &[Metal]) -> std::collections::HashMap<&str, MetalLayer> {
    let mut layers = std::collections::HashMap::new();
    for m in metals.iter().filter(|m| m.role == "device_plate") {
        layers
            .entry(m.layer.as_str())
            .or_insert_with(MetalLayer::default);
    }
    if layers.is_empty() {
        return layers;
    }
    for (i, m) in metals.iter().enumerate() {
        if let Some(layer) = layers.get_mut(m.layer.as_str()) {
            layer.order.push(i);
        }
    }
    for layer in layers.values_mut() {
        let d = wide_axis(layer.order.iter().map(|&i| {
            let r = metals[i].rect;
            [r[0], r[1]]
        }));
        layer.axis = d;
        layer
            .order
            .sort_unstable_by(|&i, &j| metals[i].rect[d].total_cmp(&metals[j].rect[d]));
        let mut end = f64::NEG_INFINITY;
        for &i in &layer.order {
            end = end.max(metals[i].rect[d + 2]);
            layer.ends.push(end);
        }
    }
    layers
}

// Persist the wire-only components separately. Via joins are applied to a
// scratch copy, so moving/removing a via never leaves a stale bridge.
#[derive(Clone, Serialize, Deserialize)]
struct WireGraph {
    index: WireIndex,
    roots: Vec<usize>,
    cuts: ViaIndex,
    // One bit per floating endpoint. None forces an exact check. Longer
    // endpoint lists are legal and always take the uncached path.
    drop_masks: Vec<Option<u8>>,
    endpoint_checks: usize,
}

impl WireGraph {
    fn update(old: WireGraph, prev: &Net, n: &Net, limit: f64) -> Option<(Self, usize)> {
        let w = &n.wires;
        if w.len() != prev.wires.len() {
            return None;
        }
        let changed: Vec<_> = w
            .iter()
            .zip(&prev.wires)
            .enumerate()
            .filter_map(|(i, (a, b))| {
                (!Rc::ptr_eq(a, b) && (a.layer != b.layer || a.rect != b.rect)).then_some(i)
            })
            .take(9)
            .collect();
        if changed.len() > 8 {
            return None;
        }
        let mut graph = old;
        graph.endpoint_checks = 0;
        if prev.top != n.top
            || prev.vias != n.vias
            || prev.ports != n.ports
            || prev.boxes != n.boxes
        {
            graph.drop_masks = vec![None; n.top];
        } else {
            // Endpoint support depends on the old and new peer footprints,
            // even across components that do not touch electrically.
            for (i, mask) in graph.drop_masks.iter_mut().enumerate() {
                let s = &w[i];
                if (!Rc::ptr_eq(s, &prev.wires[i]) && s != &prev.wires[i])
                    || changed.iter().any(|&j| {
                        let pad = if j < n.top { 0.12 } else { 0.3 };
                        [&prev.wires[j], &w[j]].iter().any(|peer| {
                            peer.layer == s.layer
                                && s.ends.iter().any(|&[x, y]| inside(peer.rect, x, y, pad))
                        })
                    })
                {
                    *mask = None;
                }
            }
        }
        if prev.vias != n.vias {
            graph.cuts = ViaIndex::new(&n.vias);
        }
        if changed.is_empty() {
            return Some((graph, 0));
        }
        // Deleting a bridge may split its entire former component. Keep
        // all other components intact, including new neighbours we join.
        let mut dirty = vec![false; w.len()];
        for &i in &changed {
            dirty[graph.roots[i]] = true;
        }
        let affected: Vec<_> = graph
            .roots
            .iter()
            .enumerate()
            .filter_map(|(i, &r)| dirty[r].then_some(i))
            .collect();
        if affected.len() > w.len() / 2 {
            return None;
        }
        let index = &mut graph.index;
        if changed.iter().any(|&i| {
            w[i].rect[0] != prev.wires[i].rect[0] || w[i].rect[2] != prev.wires[i].rect[2]
        }) {
            index.order.retain(|i| !changed.contains(i));
            for &i in &changed {
                let pos = index
                    .order
                    .partition_point(|&j| w[j].rect[0] < w[i].rect[0]);
                index.order.insert(pos, i);
            }
            let mut end = f64::NEG_INFINITY;
            for (&i, slot) in index.order.iter().zip(&mut index.end) {
                end = end.max(w[i].rect[2]);
                *slot = end;
            }
        }
        for &i in &affected {
            graph.roots[i] = i;
        }
        for &i in &affected {
            let a = &w[i];
            let lo = index.end.partition_point(|&end| a.rect[0] - end > limit);
            let hi = index
                .order
                .partition_point(|&j| w[j].rect[0] - a.rect[2] <= limit);
            for &j in &index.order[lo.min(hi)..hi] {
                if i == j || a.layer != w[j].layer {
                    continue;
                }
                let (dx, dy) = gap(a.rect, w[j].rect);
                if dx.max(0.).hypot(dy.max(0.)) <= limit {
                    join(&mut graph.roots, i, j);
                }
            }
        }
        for i in 0..w.len() {
            graph.roots[i] = root(&mut graph.roots, i);
        }
        Some((graph, affected.len()))
    }
}

fn build_graph(n: &Net, tol: f64) -> WireGraph {
    let w = &n.wires;
    let base = w.len();
    let mut p: Vec<_> = (0..base).collect();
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
    for i in 0..base {
        p[i] = root(&mut p, i);
    }
    WireGraph {
        roots: p,
        index: WireIndex::new(w),
        cuts: ViaIndex::new(&n.vias),
        drop_masks: vec![None; n.top],
        endpoint_checks: 0,
    }
}

fn check_net(n: &Net, tol: f64, bounds: Box4, mut graph: WireGraph) -> NetResult {
    let (mut opens, mut drops, mut findings) = (0, 0, Vec::new());
    let w = &n.wires;
    let base = w.len();
    let mut p = graph.roots.clone();
    p.extend(base..base + n.vias.len());
    let index = &graph.index;
    let cuts = &graph.cuts;
    for (i, v) in n.vias.iter().enumerate() {
        for &j in index.query(w, v.x, v.size * 0.5 + tol + 0.05) {
            let s = &w[j];
            if v.layers.contains(&s.layer) && inside(s.rect, v.x, v.y, v.size * 0.5 + tol + 0.05) {
                join(&mut p, base + i, j)
            }
        }
        // The larger cut owns the pair. Equal sizes use original index
        // order. One unusually large cut cannot widen every other query.
        for &j in cuts.near(&n.vias, v.x, v.y, v.size * 0.5 + 0.15) {
            let u = &n.vias[j];
            if u.size > v.size || (u.size == v.size && j >= i) {
                continue;
            }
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
        let cached = graph.drop_masks[i];
        if cached == Some(0) {
            continue;
        }
        let mut mask = 0u8;
        for (bit, &[x, y]) in s.ends.iter().enumerate() {
            if let Some(bits) = cached {
                if bits & (1 << bit) == 0 {
                    continue;
                }
            } else {
                graph.endpoint_checks += 1;
                let radius = s.width.max(cuts.max_size) * 0.75 + 0.15;
                if cuts.near(&n.vias, x, y, radius).iter().any(|&j| {
                    let v = &n.vias[j];
                    v.layers.contains(&s.layer)
                        && (v.x - x).hypot(v.y - y) <= s.width.max(v.size) * 0.75 + 0.15
                }) || n
                    .ports
                    .iter()
                    .any(|[u, v]| (u - x).hypot(v - y) <= s.width * 0.75 + 0.25)
                    || index.query(w, x, 0.3).iter().any(|&j| {
                        let t = &w[j];
                        j != i
                            && s.layer == t.layer
                            && inside(t.rect, x, y, if j < n.top { 0.12 } else { 0.3 })
                    })
                    || (!inside(bounds, x, y, 0.) && s.role.contains("dig"))
                    || n.boxes.iter().any(|r| inside(*r, x, y, 0.8))
                {
                    continue;
                }
            }
            if bit < 8 {
                mask |= 1 << bit;
            }
            drops += 1;
            if findings.len() < 100 {
                findings
                    .push(json!({"type":"floating_drop","net":n.net,"layer":s.layer,"x":x,"y":y}))
            }
        }
        graph.drop_masks[i] = (s.ends.len() <= 8).then_some(mask);
    }

    NetResult {
        graph,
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
    let layers = plate_layers(&a.metals);
    let mut candidates = Vec::new();
    for (i, m) in a
        .metals
        .iter()
        .enumerate()
        .filter(|(_, m)| m.role == "device_plate")
    {
        let layer = &layers[m.layer.as_str()];
        let d = layer.axis;
        let lo = layer.ends.partition_point(|&end| end <= m.rect[d]);
        let hi = layer
            .order
            .partition_point(|&j| a.metals[j].rect[d] < m.rect[d + 2]);
        let window = &layer.order[lo.min(hi)..hi];
        // Keep legacy report order and the exact first 100 findings.
        let ordered = if findings.len() < 100 {
            candidates.clear();
            candidates.extend_from_slice(window);
            candidates.sort_unstable();
            candidates.as_slice()
        } else {
            window
        };
        for &j in ordered {
            let b = &a.metals[j];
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
    let mut restored = 0usize;
    let mut endpoint_checks = 0usize;
    let (mut local, mut rebuilt) = (0usize, 0usize);
    for n in a.nets {
        let key = (n.net.clone(), a.bounds.map(f64::to_bits), a.tol.to_bits());
        if cache.entries.len() >= 512 && !cache.entries.contains_key(&key) {
            cache.entries.clear();
            cache.baseline.clear();
        }
        // Keep the first displaced graph for small editable nets. An undo
        // restores the exact graph, including via joins and endpoint masks.
        if let Some((saved, _)) = cache.baseline.get(&key) {
            if saved == &n {
                restored += 1;
                let row = cache.baseline.remove(&key).unwrap();
                cache.entries.insert(key.clone(), row);
            }
        }
        let result = if let Some((_, result)) = cache
            .entries
            .get(&key)
            .filter(|(old, _)| Rc::ptr_eq(old, &n) || old == &n)
        {
            hits += 1;
            result
        } else {
            if cache.baseline.len() < 16 && !cache.baseline.contains_key(&key) {
                if let Some((prev, row)) = cache.entries.get(&key) {
                    if prev.wires.len() + prev.vias.len() + prev.boxes.len() + prev.ports.len()
                        <= 256
                    {
                        cache
                            .baseline
                            .insert(key.clone(), (Rc::clone(prev), row.clone()));
                    }
                }
            }
            let patch = cache
                .entries
                .remove(&key)
                .and_then(|(prev, row)| WireGraph::update(row.graph, &prev, &n, a.tol + 0.001));
            let graph = if let Some((graph, count)) = patch {
                local += 1;
                rebuilt += count;
                graph
            } else {
                rebuilt += n.wires.len();
                build_graph(&n, a.tol)
            };
            let row = check_net(&n, a.tol, a.bounds, graph);
            endpoint_checks += row.graph.endpoint_checks;
            &cache.entries.entry(key).or_insert_with(|| (n, row)).1
        };
        opens += result.opens;
        drops += result.drops;
        findings.extend(result.findings.iter().take(100 - findings.len()).cloned());
    }
    let mut reply = json!({"schema":"workspace-evidence-v1","net_hits":hits,"plates":plates,"opens":opens,"drops":drops,"findings":findings});
    if let Some(groups) = &a.cut_groups {
        reply["via_spacing"] = via_spacing(groups, a.tol);
    }
    if a.graph_stats {
        reply["endpoint_checks"] = json!(endpoint_checks);
        reply["graph_stats"] = json!({"local_nets":local,"rebuilt_wires":rebuilt});
        if restored > 0 {
            reply["graph_stats"]["restored_nets"] = json!(restored);
        }
    }
    reply
}

impl Audit {
    pub fn valid(&self) -> bool {
        self.nets.iter().all(|n| n.top <= n.wires.len())
    }
}

// References are indices into exactly the last acknowledged frame.
// The order array is authoritative, so omitted nets are deleted.
#[derive(Default)]
pub struct Frames {
    previous: Option<(u64, Vec<Rc<Net>>)>,
}
// The cache lives outside the published workspace. Only a first, complete
// frame can seed it. Bind the checksum to both input and implementation.
struct Snapshot {
    path: std::path::PathBuf,
    key: Sha256,
}

impl Snapshot {
    fn new(frame: &[u8]) -> Option<Self> {
        let path = std::path::PathBuf::from(std::env::var_os("FLOORPLAN_INDEX_FILE")?);
        if !path.is_absolute() {
            return None;
        }
        let key = Sha256::new()
            .chain_update(include_bytes!("workspace.rs"))
            .chain_update(frame);
        Some(Self { path, key })
    }

    fn load(&self) -> Option<NetResult> {
        let data = std::fs::read(&self.path).ok()?;
        let payload = data.get(32..)?;
        let sum = self.key.clone().chain_update(payload).finalize();
        if sum[..] != data[..32] {
            return None;
        }
        serde_json::from_slice(payload).ok()
    }

    fn save(&self, row: &NetResult) -> std::io::Result<()> {
        use std::io::Write;
        let data = serde_json::to_vec(row)?;
        let tmp = self
            .path
            .with_extension(format!("{}.tmp", std::process::id()));
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)?;
        let result = (|| {
            file.write_all(&self.key.clone().chain_update(&data).finalize())?;
            file.write_all(&data)?;
            drop(file);
            std::fs::rename(&tmp, &self.path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(tmp);
        }
        result
    }
}

impl Frames {
    pub fn apply(&mut self, mut audit: Audit, cache: &mut NetCache, raw: &[u8]) -> Option<Value> {
        let seq = audit.seq?;
        if !audit.valid() || audit.base.is_some() != audit.order.is_some() {
            return None;
        }
        if let Some(base) = audit.base {
            let (last, previous) = self.previous.as_ref()?;
            if base != *last || seq <= *last {
                return None;
            }
            let order = audit.order.take()?;
            let mut changed = audit.nets.into_iter();
            let mut seen = HashSet::new();
            let mut nets = Vec::new();
            for entry in &order {
                if entry.is_null() {
                    nets.push(changed.next()?);
                } else {
                    let id = if entry.is_object() {
                        &entry["from"]
                    } else {
                        entry
                    };
                    let i = usize::try_from(id.as_u64()?).ok()?;
                    if !seen.insert(i) {
                        return None;
                    }
                    let mut net = previous.get(i)?.clone();
                    if entry.is_object() {
                        // Clone only the vector of handles. A failed patch
                        // cannot mutate the last acknowledged frame.
                        let edits = entry["wires"].as_array()?;
                        if edits.is_empty() || edits.len() > 8 {
                            return None;
                        }
                        let mut touched = HashSet::new();
                        let wires = &mut Rc::make_mut(&mut net).wires;
                        for edit in edits {
                            let (idx, wire): (usize, Wire) =
                                serde_json::from_value(edit.clone()).ok()?;
                            if !touched.insert(idx) {
                                return None;
                            }
                            *wires.get_mut(idx)? = Rc::new(wire);
                        }
                    }
                    nets.push(net);
                }
            }
            if changed.next().is_some() {
                return None;
            }
            audit.nets = nets;
        }
        let snapshot = if self.previous.is_none() && audit.base.is_none() {
            audit
                .nets
                .iter()
                .max_by_key(|n| n.wires.len())
                .filter(|n| n.wires.len() >= 1024)
                .and_then(|n| {
                    let file = Snapshot::new(raw)?;
                    let key = (
                        n.net.clone(),
                        audit.bounds.map(f64::to_bits),
                        audit.tol.to_bits(),
                    );
                    let saved = file.load();
                    let hit = saved.is_some();
                    if let Some(row) = saved {
                        cache.entries.insert(key.clone(), (Rc::clone(n), row));
                    }
                    Some((file, key, Rc::clone(n), hit))
                })
        } else {
            None
        };
        self.previous = Some((seq, audit.nets.clone()));
        let mut reply = cached(audit, cache);
        if let Some((file, key, n, hit)) = snapshot {
            if !hit {
                if let Some((net, row)) = cache.entries.get(&key) {
                    if Rc::ptr_eq(net, &n) {
                        let _ = file.save(row);
                    }
                }
            }
            reply["index_hit"] = json!(hit);
        }
        reply["seq"] = json!(seq);
        Some(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn indexed_point_queries_match_linear_scan() {
        // Mixed sizes, unsorted starts, multiple layers, very long rectangles,
        // coincident coordinates and exact padding boundaries.
        let w: Vec<_> = (0..500)
            .rev()
            .map(|i| {
                let x = (i % 87) as f64 * 0.125 - 5.;
                let y = (i % 11) as f64 * 0.25;
                Rc::new(Wire {
                    layer: format!("M{}", i % 3),
                    rect: [x, y, x + if i % 43 == 0 { 100. } else { 0.125 }, y + 0.5],
                    width: 0.125,
                    role: "sig".into(),
                    ends: vec![],
                })
            })
            .collect();
        let index = WireIndex::new(&w);
        for pad in [0., 0.12, 0.3, 0.375] {
            for i in 0..150 {
                let x = i as f64 * 0.125 - 6.;
                let y = (i % 11) as f64 * 0.25;
                let mut actual: Vec<_> = index
                    .query(&w, x, pad)
                    .iter()
                    .copied()
                    .filter(|&j| inside(w[j].rect, x, y, pad))
                    .collect();
                actual.sort_unstable();
                let expected: Vec<_> = (0..w.len())
                    .filter(|&j| inside(w[j].rect, x, y, pad))
                    .collect();
                assert_eq!(actual, expected, "x={x},y={y},pad={pad}");
            }
        }
    }
}
