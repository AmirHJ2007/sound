"""Benchmark: old protocol (v1, 17-tone MFSK) vs new protocol (v2, chirp + RS) through the
channel simulator.  The receivers are the real JavaScript code (v2 is loaded straight out of
index.html, v1 is the previous page's decoder), run in node.

  python3 bench.py [--trials 60] [--stream-trials 40] [--snr -15:21:3] [--out RESULTS.md]

Metrics
  single : one frame inside noise (random 0.3-1.5 s lead-in).  Success = correct payload.
  stream : continuous broadcast; the phone starts listening at a random moment.
           Time-to-first-decode (TTFD) from that moment, 8 s max.
  Any decoded payload that differs from the transmitted one counts as a false positive.
"""
import argparse, json, os, subprocess, sys, tempfile, time, shutil
from multiprocessing import Pool
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, ".."))
import channel as ch            # noqa: E402
import encode as v2             # noqa: E402
import legacy_encode as v1      # noqa: E402

AMP = 0.01                      # transmitter peak amplitude (same for both protocols)
FS_TX = 48000
V1_F0 = 17500.0
V2_FLOW = 17650.0
STREAM_LEN = 8.0
ALNUM = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

V2_VARIANTS = {               # name -> receiver options (same audio for all)
    "v2 no FEC (CRC only)": dict(fec="none", combine=False),
    "v2 RS hard-decision": dict(fec="hard", combine=False),
    "v2 RS + erasures (soft)": dict(fec="soft", combine=False),
    "v2 soft + combining": dict(fec="soft", combine=True),
}


def v1_frame(msg):
    v1.F0 = V1_F0
    return v1.frame(msg, FS_TX, AMP)


def tx_signal(system, msg, mode, rng):
    if system == "v1":
        f = v1_frame(msg)
        if mode == "single":
            return f, len(f) / FS_TX
        sil = np.zeros(FS_TX)                       # old CLI: frame + 1 s silence, repeated
        per = np.concatenate([f, sil])
        return np.tile(per, int(np.ceil((STREAM_LEN + 4) * FS_TX / len(per)))), len(per) / FS_TX
    x = v2.transmission(msg.encode(), FS_TX, AMP, 1 if mode == "single" else 12, V2_FLOW, 0, 0)
    per = (v2.PRE_UP + v2.PRE_DOWN + v2.n_data_symbols(len(msg)) + v2.NPAR) * v2.TSYM
    return x, per


def make_trial(args):
    system, mode, snr, idx, seed, tmp = args
    rng = np.random.default_rng(seed)                    # same seed -> same channel for v1 and v2
    msg = "".join(ALNUM[i] for i in rng.integers(0, len(ALNUM), 6))
    crng = np.random.default_rng(seed + 1)
    x, period = tx_signal(system, msg, mode, rng)
    if mode == "single":
        lead = rng.uniform(0.3, 1.5)
        x = np.concatenate([np.zeros(int(lead * FS_TX)), x, np.zeros(int(1.0 * FS_TX))])
    else:
        start = rng.uniform(0, period)                    # phone starts listening mid-broadcast
        s0 = int(start * FS_TX)
        x = x[s0: s0 + int(STREAM_LEN * FS_TX)]
    y, fs, info = ch.channel(x, crng, snr, FS_TX, amp=AMP)
    f = os.path.join(tmp, f"{system}_{mode}_{snr}_{idx}.f32")
    y.tofile(f)
    return dict(file=f, fs=fs, msg=msg, system=system, mode=mode, snr=snr, idx=idx)


def run_node(trials, tmp, tag):
    jobs = []
    for t in trials:
        if t["system"] == "v1":
            jobs.append(dict(id=f"v1|{t['idx']}", decoder="v1", file=t["file"], fs=t["fs"], opts={"fLow": V1_F0}))
        else:
            variants = V2_VARIANTS if t["mode"] == "stream" else {k: v for k, v in V2_VARIANTS.items() if not v["combine"]}
            for name, o in variants.items():
                jobs.append(dict(id=f"{name}|{t['idx']}", decoder="v2", file=t["file"], fs=t["fs"],
                                 opts=dict(o, fLow=V2_FLOW)))
    man = os.path.join(tmp, f"man_{tag}.json")
    res = os.path.join(tmp, f"res_{tag}.json")
    json.dump(dict(jobs=jobs), open(man, "w"))
    subprocess.run(["node", os.path.join(HERE, "run_rx.js"), man, res], check=True)
    return json.load(open(res))


def score(trials, out):
    by = {(t["idx"]): t for t in trials}
    rows = {}
    for r in out["results"]:
        name, idx = r["id"].split("|")
        t = by[int(idx)]
        name = "v1 baseline (MFSK)" if name == "v1" else name
        good = [m for m in r["msgs"] if m["text"] == t["msg"]]
        bad = [m for m in r["msgs"] if m["text"] != t["msg"]]
        rows.setdefault(name, []).append((good[0]["t"] if good else None, len(bad)))
    return rows


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--trials", type=int, default=60)
    ap.add_argument("--stream-trials", type=int, default=40)
    ap.add_argument("--snr", default="-15:21:3")
    ap.add_argument("--json", default=os.path.join(HERE, "results.json"))
    a = ap.parse_args()
    lo, hi, st = (float(v) for v in a.snr.split(":"))
    snrs = list(np.arange(lo, hi + 1e-9, st))
    tmp = tempfile.mkdtemp(prefix="usbench_")
    results = dict(single={}, stream={}, cpu=0.0, audio=0.0)
    t0 = time.time()
    try:
        with Pool(os.cpu_count()) as pool:
            for mode, n in (("single", a.trials), ("stream", a.stream_trials)):
                for snr in snrs:
                    args = []
                    for i in range(n):
                        seed = 1000003 * i + int((snr + 100) * 7919) + (0 if mode == "single" else 55555)
                        for s in ("v1", "v2"):
                            args.append((s, mode, float(snr), i if s == "v1" else i, seed, tmp))
                    trials = pool.map(make_trial, args)
                    for s in ("v1", "v2"):
                        tr = [t for t in trials if t["system"] == s]
                        out = run_node(tr, tmp, f"{mode}_{snr}_{s}")
                        results["cpu"] += out["cpu"]; results["audio"] += out["audio"]
                        for name, v in score(tr, out).items():
                            results[mode].setdefault(name, {})[f"{snr:g}"] = v
                    for t in trials:
                        os.remove(t["file"])
                    print(f"{mode:6s} snr {snr:+5.1f} dB done ({time.time() - t0:.0f}s)", flush=True)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    json.dump(results, open(a.json, "w"))
    print("wrote", a.json)


if __name__ == "__main__":
    main()
