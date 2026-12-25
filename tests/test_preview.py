import json
import os
import shutil
import subprocess

from test_workspace_rust import ROOT, BIN, publish


def test_preview_isolation_and_full_parity(tmp_path):
    work, reference = tmp_path/"work", tmp_path/"reference"
    publish(work)
    shutil.copytree(work, reference)
    subprocess.run(["node", ROOT/"tests/preview.cjs", work, reference, BIN],
                   check=True, timeout=30)


def test_jsonl_preview(tmp_path):
    work = tmp_path/"work"
    publish(work)
    checker = ROOT/"plugins/virtuoso-floorplan/scripts/check_routing.js"
    source = work/"dist/routing-plan.js"
    original = source.read_bytes()
    cmd = ["node", checker, work, "--edits"]
    env = dict(os.environ, FLOORPLAN_CORE_BIN=BIN)
    edit = dict(base=0, index=0, coords=[100,100,101,100])
    payload = json.dumps(edit)+"\n"
    path = tmp_path/"edits.jsonl"
    path.write_text(payload)
    proc = subprocess.run([*cmd,path], text=True, capture_output=True, env=env, timeout=10)
    reports = list(map(json.loads,proc.stdout.splitlines()))
    assert [r["seq"] for r in reports] == [0,1]
    assert reports[0]["fingerprint"] == reports[1]["fingerprint"]
    assert proc.returncode == int(not reports[-1]["report"]["ok"])
    assert reports[-1]["report"]["connectivityBackend"] == "rust"
    edit["fingerprint"] = reports[0]["fingerprint"]
    proc = subprocess.run([*cmd,"-"], input=json.dumps(edit)+"\n"+payload, text=True,
                          capture_output=True, env=env, timeout=10)
    assert proc.returncode == 2 and "stale" in proc.stderr
    assert list(map(json.loads,proc.stdout.splitlines())) == reports
    assert source.read_bytes() == original


def test_preview_worker_exit(tmp_path):
    if os.name != "posix":
        import pytest
        pytest.skip("executable fixture needs POSIX")
    work = tmp_path/"work"
    publish(work)
    checker = ROOT/"plugins/virtuoso-floorplan/scripts/check_routing.js"
    shim = tmp_path/"one-shot"
    shim.write_text("#!/usr/bin/env python3\n"
                    "import os, subprocess, sys\n"
                    "line = sys.stdin.buffer.readline()\n"
                    "sys.stdout.buffer.write(subprocess.check_output("
                    "[os.environ['REAL_CORE'], '--workspace-worker'], input=line))\n")
    shim.chmod(0o755)
    payload = "".join(json.dumps(dict(base=i, index=0, coords=[100+i,100,101+i,100]))+"\n"
                      for i in range(2))

    def run(binary):
        proc = subprocess.run(["node", checker, work, "--edits", "-"], input=payload,
                              env=dict(os.environ, FLOORPLAN_CORE_BIN=binary, REAL_CORE=BIN),
                              capture_output=True, text=True, timeout=10)
        assert proc.returncode in (0, 1), proc.stderr
        return [json.loads(line)["report"] for line in proc.stdout.splitlines()]

    rows = run(str(shim))
    assert [r["connectivityBackend"] for r in rows] == ["rust", "js", "js"]
    assert rows[1:] == run("")[1:]


def test_preview_keepalive_and_bad_frame(tmp_path, monkeypatch):
    import http.client
    import threading
    import bridge

    tmp_path = tmp_path / "work"
    publish(tmp_path)
    monkeypatch.setattr(bridge, "HERE", tmp_path)
    monkeypatch.setenv("FLOORPLAN_INDEX_FILE", "")
    with bridge.ThreadingHTTPServer(("127.0.0.1", 0), bridge.Handler) as server:
        server.preview = bridge.WirePreview()
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        client = http.client.HTTPConnection(*server.server_address, timeout=10)
        try:
            headers = {"X-Floorplan": "1", "Content-Type": "application/json"}
            client.connect()
            socket = client.sock
            for _ in range(2):
                client.request("POST", "/api/wire-preview", '{"warm":true}', headers)
                response = client.getresponse()
                assert response.status == 200
                assert json.loads(response.read()) == {"ready": True}
                assert client.sock is socket
            client.putrequest("POST", "/api/wire-preview")
            client.putheader("X-Floorplan", "1")
            client.putheader("Content-Length", "2")
            client.putheader("Content-Length", "3")
            client.endheaders(b"{}")
            response = client.getresponse()
            assert response.status == 400 and response.will_close
            response.read()
        finally:
            client.close()
            server.shutdown()
            thread.join()
            server.preview.close()


def test_worker_watchdog_rearm_and_expiry():
    import threading
    import bridge

    class Child:
        def __init__(self):
            self.killed = threading.Event()
            self.stdin = self.stdout = self

        def kill(self):
            self.killed.set()

        def wait(self):
            assert self.killed.is_set()

        def close(self):
            pass

    owner = bridge.WirePreview()
    child = owner.proc = Child()
    owner.arm(30)
    watcher = threading.Thread(target=owner.watchdog, args=(child,), daemon=True)
    watcher.start()
    with owner.lock:
        owner.arm(0)
        # A timeout must interrupt a blocked RPC even while its lock is held.
        assert child.killed.wait(2)
        replacement = owner.proc = Child()
    watcher.join(2)
    assert not watcher.is_alive()
    assert not replacement.killed.is_set()
    owner.close()
    assert replacement.killed.is_set()


def test_scheduler_samples():
    subprocess.run(["node", "-e", """
      const assert = require('node:assert/strict');
      const {delta} = require('./tests/scheduling.cjs');
      assert.equal(delta(null, [1,2,3]), null);
      assert.equal(delta([1,2,3], null), null);
      assert.equal(delta([1,2,3], [2,1,4]), null);
      assert.deepEqual(delta([1,2,3], [2000001,500002,7]),
                       {cpuMs:2,waitMs:0.5,slices:4});
    """], cwd=ROOT, check=True)


def test_chromium_input_ack_pairing():
    subprocess.run(["node", "-e", """
      const assert = require('node:assert/strict');
      const {analyse,relevant}=require('./tests/input_ack.cjs');
      const event=(name,ts,pid,tid,args={},dur=0)=>({name,ts,pid,tid,args,dur});
      const mark=(name,ts)=>event('wire-sample-'+name+'-0',ts,2,3);
      const send=event('InputRouterImpl::FilterAndSendWebInputEvent',100,1,1,{type:'MouseMove'});
      const receiver=event('WidgetInputHandlerImpl::DispatchEvent',200,2,4);
      const move=event('WidgetBaseInputHandler::OnHandleInputEvent',900,2,3,{event:'MouseMove'},100);
      const ack=event('InputRouterImpl::MouseEventHandled',1200,1,1,{type:'MouseMove'});
      const boundary=event('EventDispatch',920,2,3,{data:{type:'pointerout'}},10);
      const next=event(send.name,1300,1,1,{type:'MouseUp'});
      const rows=[mark('down',10),send,receiver,mark('start',250),move,boundary,ack,next,mark('end',1400)];
      const expected={ackMs:1.1,deliveryMs:.1,alignedWaitMs:.7,handlerMs:.1,
                      returnMs:.2,boundaryEvents:1};
      assert.deepEqual(analyse([...rows].reverse(),1),{samples:[expected],matched:1,total:1});
      assert.ok(relevant(boundary));
      assert.ok(!relevant(mark('start',1)));
      assert.equal(analyse(rows.filter(e=>e!==ack),1).samples[0],null);
      assert.equal(analyse(rows.filter(e=>e!==receiver),1).samples[0],null);
      assert.equal(analyse([...rows,{...send,ts:101}],1).samples[0],null);
      assert.equal(analyse([...rows,{...receiver,ts:201}],1).samples[0],null);
      assert.equal(analyse([...rows,{...ack,ts:1201}],1).samples[0],null);
      assert.equal(analyse(rows.map(e=>e===ack?{...e,tid:7}:e),1).samples[0],null);
      assert.equal(analyse(rows.map(e=>e===ack?{...e,ts:1400}:e),1).samples[0],null);
      assert.equal(analyse(rows.map(e=>e===move?{...e,dur:400}:e),1).samples[0],null);
      assert.equal(analyse(rows.filter(e=>e.name!=='wire-sample-down-0'),1).samples[0],null);
    """], cwd=ROOT, check=True)


def test_frame_trace_intervals():
    subprocess.run(["node", "-e", """
      const assert=require('node:assert/strict');
      const {analyse,busy}=require('./tests/frame_trace.cjs');
      const e=(name,ts,dur=0,pid=2,tid=3)=>({name,ts,dur,pid,tid,ph:'X'});
      const mark=(name,ts)=>e('wire-frame-'+name+'-0',ts);
      const tasks=[e('RunTask',50,100),e('ThreadControllerImpl::RunTask',100,150),e('RunTask',220,100)];
      assert.deepEqual(busy(tasks,100,300),{busyMs:.2,longestMs:.15});
      const rows=[mark('request',100),mark('first',200),mark('second',300),...tasks,
        e('Layout',170,50),e('BeginFrame',150,0,4,5),e('SubmitCompositorFrame',250,0,4,5)];
      const out=analyse(rows,2);
      assert.equal(out.matched,1);
      assert.equal(out.samples[1],null);
      assert.deepEqual(out.samples[0].first,{gapMs:.1,mainTask:{busyMs:.1,longestMs:.1},
        layoutPaint:{busyMs:.03,longestMs:.03},markers:{BeginFrame:1,SubmitCompositorFrame:0}});
      assert.equal(out.samples[0].second.layoutPaint.busyMs,.02);
      assert.equal(analyse([...rows,mark('first',201)],1).matched,0);
      assert.equal(analyse([mark('request',100),mark('first',200),mark('second',300)],1).samples[0].first.mainTask,null);
    """], cwd=ROOT, check=True)


def test_driver_clock_brackets():
    subprocess.run(["node", "-e", """
      const assert=require('node:assert/strict');
      const {calibrate,analyse}=require('./tests/driver_clock.cjs');
      const probes=[{name:'a',before:10,after:12},{name:'b',before:100,after:101}];
      const events=[{name:'a',ts:1011000},{name:'b',ts:1100500}];
      assert.deepEqual(calibrate(events,probes),{lo:999.5,hi:1000.5,matched:2});
      const a=analyse(events,probes,[{begin:200,end:215}],[{sendUs:1203000,ackUs:1212000}]);
      assert.deepEqual(a.samples[0],{beforeSendMs:[2.5,3.5],afterAckMs:[2.5,3.5],outsideAckMs:6});
      assert.equal(a.calibration.widthMs,1);
      assert.equal(analyse(events,probes,[{begin:200,end:205}],[{sendUs:1203000,ackUs:1212000}]).matched,0);
      assert.equal(calibrate([...events,events[0]],probes),null);
      assert.equal(calibrate([events[0],{...events[1],ts:1105000}],probes),null);
      assert.equal(calibrate(events.slice(0,1),probes),null);
    """], cwd=ROOT, check=True)


def test_body_read_intervals():
    subprocess.run(["node", "-e", """
      const assert=require('node:assert/strict');
      const {analyse}=require('./tests/body_timing.cjs');
      const g={begin:10,moved:20,released:30,observed:40,end:60};
      assert.deepEqual(analyse({responseAt:15,start:17,end:45,bytes:500},g),
        {durationMs:28,queueMs:2,moveOverlapMs:3,dispatchOverlapMs:13,
          verdictOverlapMs:10,frameOverlapMs:5,e2eOverlapMs:28,bytes:500});
      assert.deepEqual(analyse({responseAt:20,start:61,end:66},g),
        {durationMs:5,queueMs:41,moveOverlapMs:0,dispatchOverlapMs:0,
          verdictOverlapMs:0,frameOverlapMs:0,e2eOverlapMs:0,bytes:null});
      assert.equal(analyse({responseAt:20,start:19,end:22},g),null);
      assert.equal(analyse({responseAt:20,start:21,end:22},{...g,moved:5}),null);
    """], cwd=ROOT, check=True)


def test_scheduler_affinity_status():
    subprocess.run(["node", "-e", """
      const assert=require('node:assert/strict');
      const {affinityFromStatus}=require('./tests/scheduling.cjs');
      assert.equal(affinityFromStatus('Name: node\\nCpus_allowed_list:\\t0-1,4\\nThreads: 8'),'0-1,4');
      assert.equal(affinityFromStatus(null),null);
      assert.equal(affinityFromStatus('Cpus_allowed_list:\\nThreads: 8'),null);
    """], cwd=ROOT, check=True)


def test_driver_loop_gc_overlap():
    subprocess.run(["node", "-e", """
      const assert=require('node:assert/strict');
      const {gcOverlap,analyse}=require('./tests/driver_loop.cjs');
      const entries=[{startTime:5,duration:10},{startTime:14,duration:10},
                     {startTime:30,duration:5},{startTime:100,duration:2}];
      assert.deepEqual(gcOverlap(entries,10,20),{ms:10,count:2});
      const calls=[{begin:10,moved:20,released:25,end:40,elu:{active:2,idle:28,utilization:2/30}}];
      const sample=analyse(entries,calls,true).samples[0];
      assert.deepEqual(sample.moveGc,{ms:10,count:2});
      assert.deepEqual(sample.dispatchGc,{ms:14,count:2});
      assert.deepEqual(sample.e2eGc,{ms:19,count:3});
      assert.equal(sample.elu.activeMs,2);
      assert.equal(analyse([],calls,false).samples[0].e2eGc,null);
      assert.equal(analyse([], [{begin:10,moved:5,released:25,end:40}],true).matched,0);
    """], cwd=ROOT, check=True)
