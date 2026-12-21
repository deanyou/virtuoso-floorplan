import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

PLUGIN = Path(__file__).resolve().parents[1] / "plugins/virtuoso-floorplan"
sys.path.insert(0, str(PLUGIN / "scripts"))
import bridge
import build_model
import extract
import floorplan
import fp_lib
import oa_workflow
import render_layout
import reverse_import


class Workflow(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.gettempdir()) / ("floorplan-test-" + uuid4().hex)
        self.root.mkdir()
        self.work = self.root / "work"
        self.demo = PLUGIN / "examples/demo"
        self.profile = floorplan.profile_at(self.demo / "profile.json")
        self.demo_routing = json.loads((self.demo / "routing-plan.json").read_text(encoding="utf-8-sig"))

    def tearDown(self):
        shutil.rmtree(self.root)

    def test_shared_layout_and_multi_agent_queue(self):
        floorplan.publish(self.work, self.demo / "hierarchy.tsv", self.demo / "graphics.tsv", "demo", "receiver", self.profile, routing_seed=self.demo_routing)
        seed = ["node", str(PLUGIN / "scripts/seed.js"), str(self.work)]

        def inspect(layer):
            return json.loads(subprocess.check_output([*seed, "inspect", layer], encoding="utf8"))

        a = inspect("receiver/A")
        b = inspect("receiver/B")
        self.assertEqual(a["blocks"], b["blocks"])
        self.assertEqual(len([q for q in a["blocks"] if q["owner"] == "QA"]), 4)
        self.assertLess(a["matches"][0]["centroidDistance"], 1e-6)
        self.assertFalse(a["overlaps"])
        top = inspect("receiver")
        hard = next(x for x in top["blocks"] if x["id"] == "EN")
        self.assertEqual((hard["kind"], hard["w"], hard["h"]), ("standard", 3, 1.5))

        edit = self.root / "edit.json"
        edit.write_text(json.dumps([{"master": "demo/receiver", "moves": [{"id": "EN", "x": 90, "y": 15}]}]), encoding="utf-8")
        subprocess.run([*seed, "apply", str(edit)], check=True)
        self.assertEqual(next(x for x in inspect("receiver")["blocks"] if x["id"] == "EN")["x"], 90)

        prev = bridge.HERE
        try:
            bridge.HERE = self.work
            bridge.active_design.cache_clear()
            top_name, revision = bridge.active_design()
            store = bridge.Store(self.root / "test.db")
            with patch.dict(os.environ, {"ANTIGRAVITY_CONVERSATION_ID": "ag-conv-1"}, clear=False):
                bound = store.bind_worker()
                self.assertTrue(bound["bound"])
                self.assertEqual(bound["agentName"], "Antigravity")
                # 1. Floorplan action
                ident = str(uuid4())
                snap = dict(layer=top_name, design=revision, action="floorplan", actionOptions={}, userGuidance="保留差分对",
                            blocks=[dict(path=top_name + "/A", x=0, y=0, w=2, h=2, orientation=0)])
                store.submit(ident, snap)
                job = store.claim_next()
                self.assertEqual(job["snapshot"]["userGuidance"], snap["userGuidance"])
                self.assertEqual(store.reply(ident, job["claim"], {"moves": [], "reason": "已复核"})["status"], "ready")
                # 2. Routing action with inline routing
                ident2 = str(uuid4())
                snap2 = dict(snap, action="routing", actionOptions={"showRouting": True})
                store.submit(ident2, snap2)
                job2 = store.claim_next()
                self.assertEqual(store.reply(ident2, job2["claim"], {"routing": {"guardRings": [], "wires": [], "vias": [], "ports": []}, "reason": "已布线"})["status"], "ready")
                # 3. Reverse import action
                ident3 = str(uuid4())
                snap3 = dict(snap, action="reverse_import", actionOptions={"includeRouting": True})
                store.submit(ident3, snap3)
                job3 = store.claim_next()
                self.assertEqual(store.reply(ident3, job3["claim"], {"reloadRouting": True, "reason": "已反向导入"})["status"], "ready")
                # 4. Generate OA action with independentReview option
                ident4 = str(uuid4())
                snap4 = dict(snap, action="generate_oa", actionOptions={"independentReview": True})
                store.submit(ident4, snap4)
                job4 = store.claim_next()
                self.assertTrue(job4["snapshot"]["actionOptions"]["independentReview"])
                self.assertEqual(store.reply(ident4, job4["claim"], {"oaResult": {"verdict": "APPROVE"}, "reason": "已双审签核"})["status"], "ready")
                store.release()
                with self.assertRaises(ValueError):
                    store.claim_next()
            store.close()
        finally:
            bridge.HERE = prev
            bridge.active_design.cache_clear()

    def test_capture_root_terminal_mapping_and_unit_array(self):
        hierarchy = self.demo / "hierarchy.tsv"
        with self.assertRaises(ValueError):
            build_model.build(hierarchy, "demo", "other", self.profile)
        model = build_model.build(hierarchy, "demo", "receiver", self.profile)
        qa = model["cells"]["demo/input_pair"]["items"][0]
        self.assertEqual(qa["deviceNets"]["G"], qa["nets"]["gate"])
        self.assertEqual(qa["mos"]["fingerWidth"], 2)
        self.assertTrue(model["cells"]["logic_demo/enable_buf"]["layoutOnly"])
        code = extract.make_query("demo", 'A"B', self.profile, "/work/h", "/work/g")
        self.assertIn(extract.literal('A"B'), code)
        self.assertNotIn("TOPCELL", code)
        self.assertIn("widthFinger", code)

        # Verify split_units on multi-unit passive device
        item = {"name": "C0", "master": "devices_demo/c_unit", "params": {"m": "4"}, "nets": {"PLUS": "A", "MINUS": "B"}}
        rule = {"kind": "cap", "size_um": [5, 5], "split_units": True}
        out = build_model.leaf(item, rule)
        self.assertEqual(out["unitArray"]["count"], 4)
        self.assertEqual(out["unitArray"]["unitSize"], [5, 5])

    def test_headless_engine_fp_lib_and_routing_audit(self):
        floorplan.publish(self.work, self.demo / "hierarchy.tsv", self.demo / "graphics.tsv", "demo", "receiver", self.profile, routing_seed=self.demo_routing)
        state_file = self.root / "state.json"
        baseline = fp_lib.dump_baseline(self.work, state_file)
        self.assertIn("demo/input_pair", baseline["masters"])

        rep_all = fp_lib.report_all(self.work, state_file)
        self.assertEqual(rep_all["demo/receiver"]["overlaps"], 0)
        rep_pair = fp_lib.report_module(self.work, "demo/input_pair", state_file)
        self.assertEqual(fp_lib.check_pair_centroid(rep_pair, "QA", "QB"), (0.0, 0.0))

        # Test ABBA helper & zero-overlap export
        poses = fp_lib.place_abba_rows(fp_lib.unit_ids(rep_pair, "QA"), fp_lib.unit_ids(rep_pair, "QB"), 1.36, 2.8, 10.0, 10.0, rows=2)
        self.assertEqual(len(poses), 8)
        exp_res = fp_lib.export_physical_plan(self.work, state_file, edition="test-v1")
        self.assertEqual(exp_res["overlaps"], 0)

        # Demo routing passes recursive cross-hierarchy DRC pre-check cleanly
        proc = subprocess.run(["node", str(PLUGIN / "scripts/check_routing.js"), str(self.work)], capture_output=True, text=True, check=True)
        audit = json.loads(proc.stdout)
        self.assertTrue(audit["ok"])
        self.assertEqual(audit["totalViolations"], 0)
        self.assertGreater(audit["flattenedMetals"], 40)

        # Inject a deliberate M3 short and verify check_routing catches it
        rt_path = self.work / "dist/routing-plan.js"
        rt = fp_lib.load_js_object(rt_path)
        rt["masters"]["demo/input_pair"]["wires"].append(["M3", "N", 2.0, 0.80, 4.0, 0.80, 0.28, "deliberate_short"])
        fp_lib.save_js_object(rt_path, "ROUTING_PLAN", rt)
        proc_bad = subprocess.run(["node", str(PLUGIN / "scripts/check_routing.js"), str(self.work)], capture_output=True, text=True)
        self.assertNotEqual(proc_bad.returncode, 0)
        bad_audit = json.loads(proc_bad.stdout)
        self.assertGreater(bad_audit["counts"]["short"], 0)

    def test_reverse_import_oa_blueprint_and_render(self):
        floorplan.publish(self.work, self.demo / "hierarchy.tsv", self.demo / "graphics.tsv", "demo", "receiver", self.profile, routing_seed=self.demo_routing)

        # 1. Read-only SKILL export & L-shaped polygon scanline decomposition
        skill = reverse_import.make_layout_dump_skill("demo", "input_pair", "/tmp/ip.dump")
        self.assertIn('"r"', skill)
        self.assertIn("dbClose(cv)", skill)
        l_poly = [(0, 0), (4, 0), (4, 1), (1, 1), (1, 3), (0, 3)]
        rects = reverse_import.poly_to_rects(l_poly)
        self.assertEqual(len(rects), 2)
        total_area = sum((x1 - x0) * (y1 - y0) for x0, y0, x1, y1 in rects)
        self.assertAlmostEqual(total_area, 6.0, places=4)

        dump = self.root / "sample.dump"
        dump.write_text(
            "CELL demo/input_pair 0 0 10 6\n"
            "LBL METAL2 pin \"P\" 1 5\n"
            "RECT METAL2 drawing 0.5 4.8 8.0 5.2 P\n"
            "PATH METAL3 drawing 0.3 1 1 8 2 OUT 1,1 8,1 8,2\n"
            "POLY METAL1 drawing 0 0 4 3 TAIL 0,0 4,0 4,1 1,1 1,3 0,3\n"
            "VIA VIA23 1 5 0.85 4.85 1.15 5.15\n",
            encoding="utf-8",
        )
        imp = reverse_import.import_dump_to_workspace(self.work, dump, "demo/input_pair")
        self.assertEqual(imp["wires"], 5)
        self.assertEqual(imp["vias"], 1)
        self.assertEqual(imp["ports"], 1)

        # 2. OA blueprint with copy-on-write naming & independent review toggle
        self.assertEqual(oa_workflow.safe_copy_name("input_pair", "gemini", 1), "input_pair_gemini")
        self.assertEqual(oa_workflow.safe_copy_name("input_pair", "gemini", 2), "input_pair_gemini_v2")
        bp_file = self.root / "bp.json"
        bp = oa_workflow.export_oa_blueprint(self.work, "demo/input_pair", bp_file, agent_tag="ai", independent_review=True)
        self.assertEqual(bp["copyOnWriteTarget"]["cell"], "input_pair_ai")
        self.assertTrue(bp["independentReview"]["enabled"])
        self.assertEqual(len(bp["independentReview"]["rounds"]), 2)
        self.assertEqual(len(bp["signoffChecklist"]), 6)

        # 3. Headless PNG render with routing overlay
        png = self.root / "pair.png"
        render_layout.render_module(self.work, "demo/input_pair", png, show_routing=True)
        self.assertTrue(png.exists() and png.stat().st_size > 10_000)

    def test_v1_1_replica_signoff_snapshot_and_abutment(self):
        # 1. Copy-on-write replica SKILL generation
        skill = extract.make_replica_skill("demo", "receiver", "receiver_codex")
        self.assertIn('"r"', skill)
        self.assertIn("dbCopyCellView", skill)
        self.assertIn("dbPurge", skill)
        with self.assertRaises(ValueError):
            extract.make_replica_skill("demo", "receiver", "receiver")

        # 2. Upfront signoff & metal rules persistence
        floorplan.publish(self.work, self.demo / "hierarchy.tsv", self.demo / "graphics.tsv", "demo", "receiver", self.profile, routing_seed=self.demo_routing)
        sc = json.loads((self.work / "dist/signoff-config.json").read_text(encoding="utf-8"))
        self.assertEqual(sc["signoff"]["drc_rules"], "demo/calibre_drc.rules")
        self.assertEqual(sc["signoff"]["lvs_rules"], "demo/calibre_lvs.rules")

        # 3. Live browser snapshot truth + MOS & resistor native segSp abutment calibration
        snap_file = self.root / "live_snap.json"
        snap_payload = {
            "id": str(uuid4()),
            "claim": "test",
            "snapshot": {
                "master": "demo/input_pair",
                "overlapPairs": [],
                "blocks": [
                    # 2 abutted MOS fingers moved to live x=10.00 and x=11.36 (not workspace default!)
                    {"path": "receiver/A/QA@1.1", "owner": "QA", "master": "devices_demo/n_unit", "kind": "nmos", "orientation": 0, "x": 10.00, "y": 5.00, "w": 1.36, "h": 2.80, "nets": {}},
                    {"path": "receiver/A/QB@1.1", "owner": "QB", "master": "devices_demo/n_unit", "kind": "nmos", "orientation": 0, "x": 11.36, "y": 5.00, "w": 1.36, "h": 2.80, "nets": {}},
                    # 1 active resistor (estimated 1.60 um) + 1 flanking dummy (estimated 1.60 um) with 0.25 um web gap
                    {"path": "receiver/A/RD", "owner": "RD", "master": "devices_demo/r_unit", "kind": "res", "orientation": 0, "x": 0.0, "y": 2.00, "w": 10.0, "h": 1.60, "nets": {}},
                    {"path": "receiver/A/RD_DUM", "owner": "RD_DUM", "master": "devices_demo/r_unit", "kind": "res", "orientation": 0, "x": 0.0, "y": 0.15, "w": 10.0, "h": 1.60, "nets": {}},
                ],
            },
        }
        snap_file.write_text(json.dumps(snap_payload), encoding="utf-8")
        bp_file = self.root / "bp_live.json"
        bp = oa_workflow.export_oa_blueprint(self.work, "demo/input_pair", bp_file, agent_tag="codex", snapshot_path=snap_file)
        self.assertEqual(bp["coordinateSource"], "live_browser_snapshot")
        self.assertEqual(bp["missingSignoffRules"], [])
        self.assertEqual(bp["signoffConfig"]["drc_rules"], "demo/calibre_drc.rules")
        # MOS row detected as 1 abutted group of 2 fingers at live shifted x
        self.assertEqual(len(bp["abutment"]["mosGroups"]), 1)
        self.assertEqual(bp["abutment"]["mosGroups"][0]["count"], 2)
        # Resistor + dummy stack detected & aligned at exact native w + segSp = 1.00 + 0.25 = 1.25 um center-to-center!
        self.assertEqual(len(bp["abutment"]["resistorGroups"]), 1)
        rm = bp["abutment"]["resistorGroups"][0]["members"]
        self.assertAlmostEqual(abs(rm[1]["oaAlignedCenter"][1] - rm[0]["oaAlignedCenter"][1]), 1.25, places=3)

    def test_v1_2_builtin_mailbox_ciw_link(self):
        import threading
        import time
        import fp_link

        # 1. Verify SKILL generation & link-init CLI
        il_out = self.root / "fp_link.il"
        info = fp_link.deploy_ciw_skill("/home/demo_user/.fp_link", out=il_out)
        self.assertEqual(info["ciw_load_command"], 'load("/home/demo_user/.fp_link/fp_link.il")')
        skill_text = il_out.read_text(encoding="utf-8")
        self.assertIn("ipcBeginProcess", skill_text)
        self.assertIn("errsetstring", skill_text)
        self.assertIn("ipcGetPid", skill_text)
        self.assertIn("fpLinkStop", skill_text)

        # 2. Spin up a simulated local CIW mailbox session (PID 42424)
        mb_root = self.root / "mb_root"
        sess = mb_root / "fp_ciw_42424"
        (sess / "inbox").mkdir(parents=True)
        (sess / "outbox").mkdir(parents=True)
        (sess / "session.json").write_text(
            json.dumps({"protocol": "fp-mailbox-v1", "pid": 42424, "host": "simhost", "cwd": "/work", "dir": str(sess)}),
            encoding="utf-8",
        )
        stop_ev = threading.Event()
        seen_payloads = []

        def fake_ciw_loop():
            while not stop_ev.is_set():
                for req in sorted((sess / "inbox").glob("*.req")):
                    req_id = req.stem
                    code = req.read_text(encoding="utf-8").strip()
                    req.unlink()
                    seen_payloads.append(code)
                    if code == "ipcGetPid()":
                        ok, val, err = 1, "42424", ""
                    elif code == "1+2":
                        ok, val, err = 1, "3", ""
                    elif "BOOM" in code:
                        ok, val, err = 0, "", '("Error: simulated BOOM")'
                    else:
                        ok, val, err = 1, '("REPLICA_OK" "demo" "receiver_fp" ("schematic"))', ""
                    resp = (
                        f"FP_LINK_V1\nOK {ok}\nPID 42424\n"
                        f"VAL_BEGIN {req_id}\n{val}\nVAL_END {req_id}\n"
                        f"ERR_BEGIN {req_id}\n{err}\nERR_END {req_id}\n"
                    )
                    tmp = sess / "outbox" / f"{req_id}.tmp"
                    tmp.write_text(resp, encoding="utf-8")
                    tmp.replace(sess / "outbox" / f"{req_id}.res")
                time.sleep(0.05)

        t = threading.Thread(target=fake_ciw_loop, daemon=True)
        t.start()
        try:
            with fp_link.MailboxClient(mb_root, pid=42424, mount=mb_root, poll_interval=0.05) as client:
                sessions = client.list_sessions()
                self.assertEqual(len(sessions), 1)
                self.assertEqual(sessions[0]["pid"], 42424)
                self.assertEqual(client.handshake_virtuoso_pid(timeout=5.0), 42424)

                res_ok = client.execute_skill("1+2", timeout=5.0)
                self.assertTrue(res_ok.ok)
                self.assertEqual(res_ok.output, "3")
                self.assertEqual(res_ok.pid, 42424)

                res_err = client.execute_skill('error("BOOM")', timeout=5.0)
                self.assertFalse(res_err.ok)
                self.assertTrue(any("BOOM" in e for e in res_err.errors))

            # 3. Verify floorplan.py CLI link-status & eval-skill with PID check
            st_proc = subprocess.run(
                [sys.executable, str(PLUGIN / "scripts/floorplan.py"), "link-status", "--mailbox", str(mb_root), "--mailbox-mount", str(mb_root), "--pid", "42424"],
                capture_output=True, text=True, check=True,
            )
            st_json = json.loads(st_proc.stdout)
            self.assertTrue(st_json["live"]["ok"])
            self.assertEqual(st_json["live"]["pid"], 42424)

            ev_proc = subprocess.run(
                [sys.executable, str(PLUGIN / "scripts/floorplan.py"), "eval-skill", "--mailbox", str(mb_root), "--mailbox-mount", str(mb_root), "--pid", "42424", "--code", "1+2"],
                capture_output=True, text=True, check=True,
            )
            ev_json = json.loads(ev_proc.stdout)
            self.assertTrue(ev_json["ok"])
            self.assertEqual(ev_json["output"], "3")
        finally:
            stop_ev.set()
            t.join(timeout=2.0)

    def test_v1_3_pcell_calibration_plate_shorts_opens_and_rebuild(self):
        import pcell_calibrate

        # 1. Build a small capacitor-bank schematic & publish workspace with estimated 11x11 cap size
        h = self.root / "cal_h.tsv"
        g = self.root / "cal_g.tsv"
        h.write_text(
            "CELL\tdemo\tcap_top\tnil\n"
            "PIN\tINP\nPIN\tOUTP\n"
            "INST\tC0\tpdk\tmimcap_demo\n"
            "PAR\tw\t\"10u\"\nPAR\tl\t\"10u\"\nPAR\tm\t\"2\"\n"
            "NET\tPLUS\tOUTP\nNET\tMINUS\tINP\n",
            encoding="utf-8",
        )
        g.write_text(
            'CELL\t("demo" "cap_top" ((0 0) (10 10)))\n'
            'SYM\t(1 ((0 0) (2 2)) 0)\n'
            'S\t("rect" "device" "drawing" ((0 0) (2 2)))\n'
            'INST\t("C0" "pdk" "mimcap_demo" 1 ((2 2) "R0" 1) ((2 2) (4 4)))\n'
            'PINS\t("C0" (("PLUS" "OUTP") ("MINUS" "INP")))\n',
            encoding="utf-8",
        )
        prof = {
            "devices": {
                "pdk/mimcap_demo": {"kind": "cap", "split_units": True, "size_um": [11.0, 11.0]},
            },
            "signoff": {"drc_rules": "demo/drc.rules", "lvs_rules": "demo/lvs.rules"},
        }
        floorplan.publish(self.work, h, g, "demo", "cap_top", prof)

        # 2. Verify collect_unique_pcells & SKILL generator (zero-artifact unwindProtect)
        design_before = fp_lib.load_design(self.work)
        variants = pcell_calibrate.collect_unique_pcells(design_before, prof)
        self.assertEqual(len(variants), 1)
        self.assertEqual(variants[0]["sig"], "pdk/mimcap_demo|w=10u,l=10u")
        sk = pcell_calibrate.make_calibration_skill("demo", variants, "/tmp/cal.tsv")
        self.assertIn("unwindProtect", sk)
        self.assertIn("ddDeleteObj", sk)

        # 3. Apply calibrated real PCell TSV (real 14.8 x 14.8 um bBox, M6=PLUS plate & M5=MINUS plate)
        cal_tsv = self.root / "cal.tsv"
        cal_tsv.write_text(
            "PCELL\tpdk/mimcap_demo|w=10u,l=10u\tcap\t-2.4000\t-2.4000\t12.4000\t12.4000\n"
            "TERM\tpdk/mimcap_demo|w=10u,l=10u\tPLUS\tMETAL6\t0.0000\t0.0000\t10.0000\t10.0000\n"
            "TERM\tpdk/mimcap_demo|w=10u,l=10u\tMINUS\tMETAL5\t-0.4000\t-0.4000\t10.4000\t10.4000\n",
            encoding="utf-8",
        )
        subprocess.run(
            [sys.executable, str(PLUGIN / "scripts/floorplan.py"), "calibrate-pcells",
             "--work", str(self.work), "--from-tsv", str(cal_tsv), "--apply"],
            check=True, capture_output=True, text=True,
        )
        design_after = fp_lib.load_design(self.work)
        sch_after = fp_lib.load_js_object(self.work / "dist/schematic-data.js")
        # 1:1 calibrated size & schematic revision synchronized!
        self.assertEqual(design_after["cells"]["demo/cap_top"]["items"][0]["unitArray"]["unitSize"], [14.8, 14.8])
        self.assertEqual(design_after["revision"], sch_after["revision"])

        # 4. Place C0@1 at (0,0) and C0@2 at (16,0); test device-plate short catching vs same-net bridge!
        fp_lib.save_js_object(self.work / "dist/physical-plan.js", "PHYSICAL_PLAN", {
            "revision": design_after["revision"],
            "edition": "cal-test",
            "masters": {"demo/cap_top": {"C0@1": [0.0, 0.0, 0], "C0@2": [16.0, 0.0, 0]}},
            "notes": {},
        })

        # 4a. Foreign-net M5 (OUTP) crossing over C0@1's M5 MINUS plate (INP) MUST fail with device_plate_short!
        fp_lib.save_js_object(self.work / "dist/routing-plan.js", "ROUTING_PLAN", {
            "revision": design_after["revision"],
            "edition": "bad-plate",
            "masters": {
                "demo/cap_top": {
                    "guardRings": [],
                    "wires": [["M5", "OUTP", 2.0, 7.4, 24.0, 7.4, 1.0, "bad_m5_over_minus"]],
                    "vias": [],
                    "ports": [{"name": "OUTP", "net": "OUTP", "layer": "M5", "x": 2.0, "y": 7.4}],
                }
            },
        })
        proc_bad = subprocess.run(["node", str(PLUGIN / "scripts/check_routing.js"), str(self.work)], capture_output=True, text=True)
        self.assertNotEqual(proc_bad.returncode, 0)
        bad_audit = json.loads(proc_bad.stdout)
        self.assertGreater(bad_audit["counts"]["devicePlateShort"], 0)
        if os.environ.get("FLOORPLAN_CORE_BIN"):
            self.assertEqual(bad_audit["connectivityBackend"], "rust")
            self.assertIn("device_plate_short", [v["type"] for v in bad_audit["violations"]])

        # 4b. Clean routing: same-net M5 (INP) bridging MINUS plates + same-net M6 (OUTP) bridging PLUS plates -> 0 violations!
        fp_lib.save_js_object(self.work / "dist/routing-plan.js", "ROUTING_PLAN", {
            "revision": design_after["revision"],
            "edition": "clean-plate",
            "masters": {
                "demo/cap_top": {
                    "guardRings": [],
                    "wires": [
                        ["M5", "INP", 7.4, 7.4, 23.4, 7.4, 2.0, "cap_minus_m5"],
                        ["M6", "OUTP", 7.4, 7.4, 23.4, 7.4, 2.0, "cap_plus_m6"],
                    ],
                    "vias": [],
                    "ports": [
                        {"name": "INP", "net": "INP", "layer": "M5", "x": 7.4, "y": 7.4},
                        {"name": "OUTP", "net": "OUTP", "layer": "M6", "x": 23.4, "y": 7.4},
                    ],
                }
            },
        })
        proc_ok = subprocess.run(["node", str(PLUGIN / "scripts/check_routing.js"), str(self.work)], capture_output=True, text=True, check=True)
        ok_audit = json.loads(proc_ok.stdout)
        self.assertTrue(ok_audit["ok"])
        self.assertEqual(ok_audit["devicePlates"], 4)
        self.assertEqual(ok_audit["totalViolations"], 0)

        # 5. Export oa-blueprint and verify strict 1:1 calibrationAudit & exact oaTerminals!
        bp_out = self.root / "bp_cal.json"
        bp = oa_workflow.export_oa_blueprint(self.work, "demo/cap_top", bp_out, agent_tag="test")
        self.assertEqual(bp["schema"], "oa-blueprint-v1.3")
        self.assertTrue(bp["calibrationAudit"]["isStrictOneToOne"])
        self.assertEqual(bp["calibrationAudit"]["maxSizeMismatchUm"], 0.0)
        self.assertIn("PLUS", bp["blocks"][0]["oaTerminals"])
        self.assertEqual(bp["blocks"][0]["oaTerminals"]["PLUS"][0]["layer"], "METAL6")

    def test_v1_3_1_plan_hash_rotated_render_and_calibre_signoff(self):
        import calibre_signoff

        floorplan.publish(self.work, self.demo / "hierarchy.tsv", self.demo / "graphics.tsv", "demo", "receiver", self.profile, routing_seed=self.demo_routing)
        state_file = self.root / "state_v131.json"
        st = fp_lib.dump_baseline(self.work, state_file)

        # 1. planHash changes whenever exported masters change, even under identical edition string
        exp1 = fp_lib.export_physical_plan(self.work, state_file, edition="same-edition")
        self.assertIn("planHash", exp1)
        self.assertEqual(len(exp1["planHash"]), 12)
        phys1 = fp_lib.load_js_object(self.work / "dist/physical-plan.js")
        self.assertEqual(phys1["planHash"], exp1["planHash"])

        # Re-exporting identical state yields identical planHash
        exp1_dup = fp_lib.export_physical_plan(self.work, state_file, edition="same-edition")
        self.assertEqual(exp1_dup["planHash"], exp1["planHash"])

        # Mutate a block & rotate submodule receiver/A (demo/input_pair) by 90 deg (o=1) in parent demo/receiver
        rep_pair_before = fp_lib.report_module(self.work, "demo/input_pair", state_file)
        w0, h0 = rep_pair_before["bbox"]["w"], rep_pair_before["bbox"]["h"]
        # Ensure asymmetric submodule bbox so a 90-deg swap is unambiguous
        self.assertNotAlmostEqual(w0, h0, places=2)

        st["masters"]["demo/input_pair"]["RD"][0] += 5.0
        st["masters"]["demo/receiver"]["A"][2] = 1
        # Keep B clear of rotated A so zero-overlap gate passes
        st["masters"]["demo/receiver"]["B"][0] += 30.0
        state_file.write_text(json.dumps(st, indent=2), encoding="utf-8")

        exp2 = fp_lib.export_physical_plan(self.work, state_file, edition="same-edition")
        self.assertNotEqual(exp2["planHash"], exp1["planHash"])

        # 2. Rotated submodule report & render MUST preserve unrotated local w/h (not swapped!)
        rep_pair_rot = fp_lib.report_module(self.work, "demo/input_pair", state_file)
        expected_w = max(b["x"] + b["w"] for b in rep_pair_rot["blocks"] if b["w"] > 0) - min(b["x"] for b in rep_pair_rot["blocks"] if b["w"] > 0)
        expected_h = max(b["y"] + b["h"] for b in rep_pair_rot["blocks"] if b["h"] > 0) - min(b["y"] for b in rep_pair_rot["blocks"] if b["h"] > 0)
        self.assertAlmostEqual(rep_pair_rot["bbox"]["w"], expected_w, places=2)
        self.assertAlmostEqual(rep_pair_rot["bbox"]["h"], expected_h, places=2)
        self.assertGreater(rep_pair_rot["bbox"]["w"], rep_pair_rot["bbox"]["h"])

        png_rot = self.root / "pair_rotated_parent.png"
        rend_rep = render_layout.render_module(self.work, "demo/input_pair", png_rot, state_path=state_file, show_routing=True)
        self.assertAlmostEqual(rend_rep["bbox"]["w"], expected_w, places=2)
        self.assertAlmostEqual(rend_rep["bbox"]["h"], expected_h, places=2)
        self.assertTrue(png_rot.exists() and png_rot.stat().st_size > 10_000)

        # 3. Generic Calibre signoff script generator & thread-cap guard
        signoff_dir = self.root / "signoff_run"
        with self.assertRaises(ValueError):
            calibre_signoff.generate_signoff_bundle(
                out_dir=signoff_dir,
                cell="receiver_ai",
                gds_path="/proj/receiver_ai.gds",
                cdl_path="/proj/receiver_ai.cdl",
                work_dir=self.work,
                stages=["drc", "lvs"],
                threads=9,  # exceeds demo profile max_threads=5
            )

        prep_proc = subprocess.run(
            [
                sys.executable, str(PLUGIN / "scripts/floorplan.py"), "signoff-prep",
                "--work", str(self.work),
                "--cell", "receiver_ai",
                "--gds", "/proj/receiver_ai.gds",
                "--cdl", "/proj/receiver_ai.cdl",
                "--out-dir", str(signoff_dir),
                "--stages", "drc,antenna,lvs,pex",
                "--threads", "2",
                "--scheduler", "bsub",
                "--remote-dir", "/proj/signoff_run",
            ],
            capture_output=True, text=True, check=True,
        )
        mf = json.loads(prep_proc.stdout)
        self.assertEqual(mf["stages"], ["drc", "antenna", "lvs", "pex"])
        self.assertEqual(mf["threads"], 2)
        self.assertEqual(mf["maxThreads"], 5)
        self.assertIn("bsub -n 2", mf["submitCommand"])
        # Verify strict LF endings in generated SVRF and shell scripts
        for fname in ("run_drc.svrf", "run_antenna.svrf", "run_lvs.svrf", "run_pex.svrf", "run_signoff.sh"):
            raw_bytes = (signoff_dir / fname).read_bytes()
            self.assertNotIn(b"\r\n", raw_bytes)

        # 4. Generic Calibre report parser: failing run (--strict exits non-zero) then clean run (overallPass=True)
        (signoff_dir / "receiver_ai.drc.summary").write_text(
            "TOTAL DRC RuleChecks Executed:  120\n"
            "TOTAL DRC Results Generated:    3 (7)\n"
            "RULECHECK M1.S.1 ............... TOTAL Result Count = 2 (5)\n"
            "RULECHECK VIA1.S.1 ............. TOTAL Result Count = 1 (2)\n",
            encoding="utf-8",
        )
        (signoff_dir / "receiver_ai.ant.summary").write_text(
            "TOTAL DRC RuleChecks Executed:  24\n"
            "TOTAL DRC Results Generated:    0 (0)\n",
            encoding="utf-8",
        )
        (signoff_dir / "receiver_ai.lvs.report").write_text(
            "OVERALL COMPARISON RESULTS\n"
            "  #   #    INCORRECT\n"
            "CELL SUMMARY\n"
            "  Ports:         10    12\n"
            "  Nets:          40    42\n"
            "  Instances:     80    80\n"
            "  Property Errors: 2\n",
            encoding="utf-8",
        )
        (signoff_dir / "receiver_ai.erc.summary").write_text(
            "TOTAL ERC RuleChecks Executed:  10\n"
            "TOTAL ERC Results Generated:    1 (1)\n"
            "RULECHECK floating.nwell ....... TOTAL Result Count = 1 (1)\n",
            encoding="utf-8",
        )
        (signoff_dir / "receiver_ai.pex.report").write_text(
            "PEX Extraction Completed\nTotal Resistors: 1200\nTotal Capacitors: 3400\n",
            encoding="utf-8",
        )

        bad_proc = subprocess.run(
            [sys.executable, str(PLUGIN / "scripts/floorplan.py"), "signoff-parse", "--dir", str(signoff_dir), "--strict"],
            capture_output=True, text=True,
        )
        self.assertNotEqual(bad_proc.returncode, 0)
        bad_rep = json.loads(bad_proc.stdout)
        self.assertFalse(bad_rep["overallPass"])
        self.assertEqual(bad_rep["stages"]["drc"]["totalHier"], 3)
        self.assertEqual(bad_rep["stages"]["drc"]["totalFlat"], 7)
        self.assertEqual(bad_rep["stages"]["drc"]["rules"][0]["rule"], "M1.S.1")
        self.assertTrue(bad_rep["stages"]["antenna"]["passed"])
        self.assertEqual(bad_rep["stages"]["lvs"]["status"], "INCORRECT")
        self.assertEqual(bad_rep["stages"]["lvs"]["propertyErrors"], 2)
        self.assertEqual(bad_rep["stages"]["erc"]["totalFlat"], 1)
        self.assertEqual(bad_rep["stages"]["pex"]["resistors"], 1200)

        # Now replace failing reports with clean results and verify overallPass=True with --strict exit 0
        (signoff_dir / "receiver_ai.drc.summary").write_text(
            "TOTAL DRC RuleChecks Executed:  120\n"
            "TOTAL DRC Results Generated:    0 (0)\n",
            encoding="utf-8",
        )
        (signoff_dir / "receiver_ai.lvs.report").write_text(
            "OVERALL COMPARISON RESULTS\n"
            "  #   #    CORRECT\n"
            "CELL SUMMARY\n"
            "  Ports:         12    12\n"
            "  Nets:          42    42\n"
            "  Instances:     80    80\n",
            encoding="utf-8",
        )
        (signoff_dir / "receiver_ai.erc.summary").write_text(
            "TOTAL ERC RuleChecks Executed:  10\n"
            "TOTAL ERC Results Generated:    0 (0)\n",
            encoding="utf-8",
        )
        ok_proc = subprocess.run(
            [sys.executable, str(PLUGIN / "scripts/floorplan.py"), "signoff-parse", "--dir", str(signoff_dir), "--strict"],
            capture_output=True, text=True, check=True,
        )
        ok_rep = json.loads(ok_proc.stdout)
        self.assertTrue(ok_rep["overallPass"])
        self.assertEqual(ok_rep["stages"]["lvs"]["status"], "CORRECT")
        self.assertTrue(ok_rep["stages"]["lvs"]["ports"]["matched"])

    def test_v1_3_2_reverse_import_pathseg_guardring_and_abutment(self):
        """Verify v1.3.2 OA pathSeg + VIA net dump/parse, auto 4-bar GuardRing extraction,
        1:1 Y-flipped reverse placement with orientation offset, and legal MOS abutment tolerance."""
        sys.path.insert(0, str(PLUGIN / "scripts"))
        import reverse_import

        # 1. SKILL exporter emits pathSeg and VIA net names
        skill_code = reverse_import.make_layout_dump_skill("demo", "input_pair", "/tmp/out.dump")
        self.assertIn('ot == "pathSeg"', skill_code)
        self.assertIn("PATHSEG", skill_code)
        self.assertIn("v~>net~>name", skill_code)

        # 2. Parse dump with PATHSEG, VIA net, 4-bar M1_NACTIVE guard ring, and head-to-head + shared-S/D MOS
        tmp = Path(tempfile.mkdtemp(prefix="floorplan-test-v132-"))
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        work = tmp / "work"
        subprocess.run(
            [sys.executable, str(PLUGIN / "scripts/floorplan.py"), "demo", "--work", str(work)],
            check=True, capture_output=True, text=True,
        )
        # Inspect demo/input_pair blocks to craft a realistic OA dump matching its MOS unit sizes
        rep_proc = subprocess.run(
            ["node", str(PLUGIN / "scripts/engine.js"), str(work), "report", "-", "demo/input_pair"],
            check=True, capture_output=True, text=True,
        )
        rep = json.loads(rep_proc.stdout)
        blks = rep["blocks"]
        self.assertGreaterEqual(len(blks), 2)
        bw, bh = blks[0]["w"], blks[0]["h"]

        # Place blocks as abutting rows (shared S/D horizontal + 0.05 um vertical well-endcap touch)
        # surrounded by a 4-bar M1_NACTIVE guard ring plus PATHSEG metal wires and named VIAs
        dump_lines = [
            f"CELL demo/input_pair -4.0 -4.0 {bw * 4 + 4.0:.3f} {bh * 2 + 4.0:.3f}",
        ]
        # Half of blocks on top row (R180), half on bottom row (R0) with 0.05 um vertical NWELL margin overlap
        half = max(1, len(blks) // 2)
        for idx, b in enumerate(blks):
            col = idx % half
            row = idx // half
            # Overlap slightly along X (shared S/D abutment: pitch = bw - 0.15)
            x0 = col * max(0.5, bw - 0.15)
            y0 = (bh - 0.05) if row == 0 else 0.0
            orient = "R180" if row == 0 else "R0"
            dump_lines.append(
                f"INST {b['id']} pmos_demo {orient} {x0:.3f} {y0:.3f} {x0:.3f} {y0:.3f} {x0 + bw:.3f} {y0 + bh:.3f}"
            )
        # 4-bar M1_NACTIVE guard ring around the devices
        gx0, gy0, gx1, gy1 = -3.0, -3.0, bw * 4 + 3.0, bh * 2 + 3.0
        dump_lines.extend([
            f"INST GR_BOT M1_NACTIVE R0 0 0 {gx0:.3f} {gy0:.3f} {gx1:.3f} {gy0 + 1.0:.3f}",
            f"INST GR_TOP M1_NACTIVE R0 0 0 {gx0:.3f} {gy1 - 1.0:.3f} {gx1:.3f} {gy1:.3f}",
            f"INST GR_L M1_NACTIVE R0 0 0 {gx0:.3f} {gy0 + 0.5:.3f} {gx0 + 1.0:.3f} {gy1 - 0.5:.3f}",
            f"INST GR_R M1_NACTIVE R0 0 0 {gx1 - 1.0:.3f} {gy0 + 0.5:.3f} {gx1:.3f} {gy1 - 0.5:.3f}",
            f"PATHSEG METAL2 drawing 0.28 0.0 1.0 {bw:.3f} 1.0 INP",
            f"PATHSEG METAL3 drawing 0.32 1.0 0.0 1.0 {bh:.3f} OUTP",
            f"VIA M3_M2 1.0 1.0 0.8 0.8 1.2 1.2 OUTP",
            f'LBL METAL2 pin "VDD" 0.0 {gy1 - 0.5:.3f}',
        ])
        dump_path = tmp / "input_pair.dump"
        dump_path.write_text("\n".join(dump_lines) + "\n", encoding="utf-8")

        moves_path = tmp / "reply.json"
        res = reverse_import.import_dump_to_workspace(
            work, dump_path, "demo/input_pair",
            moves_out=moves_path, apply_placement=True,
        )
        self.assertEqual(res["wires"], 2)
        self.assertEqual(res["vias"], 1)
        self.assertEqual(res["matchedBlocks"], len(blks))
        self.assertTrue(res["placementApplied"])

        # Verify routing-plan.js contains standard outer/inner guardRing + named VIA + PATHSEG wires
        import fp_lib
        rt = fp_lib.load_js_object(work / "dist" / "routing-plan.js")["masters"]["demo/input_pair"]
        self.assertEqual(len(rt["guardRings"]), 1)
        gr = rt["guardRings"][0]
        self.assertEqual(gr["type"], "GUARD_NW")
        self.assertEqual(gr["net"], "VDD")
        self.assertEqual(len(gr["outer"]), 4)
        self.assertEqual(len(gr["inner"]), 4)
        self.assertEqual(rt["vias"][0][1], "OUTP")
        self.assertTrue(any(w[7] == "imported_pathseg" and w[1] == "INP" for w in rt["wires"]))

        # Verify engine reports 0 overlaps with legal shared-S/D + 0.05 um well-endcap abutment
        rep_after = json.loads(subprocess.run(
            ["node", str(PLUGIN / "scripts/engine.js"), str(work), "report", "-", "demo/input_pair"],
            check=True, capture_output=True, text=True,
        ).stdout)
        self.assertEqual(rep_after["overlaps"], 0)


if __name__ == "__main__":
    unittest.main()
