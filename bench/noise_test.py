"""False-positive test: minutes of signal-free audio through the v2 receiver (node, same code as index.html).

  python3 noise_test.py [--minutes 20]

Each minute uses a different noise mix: white noise at several levels, café babble with clinks,
clipping, 44.1/48 kHz.  Every third minute also carries a foreign ultrasonic beacon (the old v1 MFSK
protocol) through the channel.  Reports decoded messages (must be 0) and preamble locks per minute.
"""
import argparse, json, os, subprocess, sys, tempfile, shutil
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import channel as ch, legacy_encode as v1  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--minutes", type=int, default=20)
a = ap.parse_args()
tmp = tempfile.mkdtemp(prefix="usnoise_")
jobs = []
try:
    for i in range(a.minutes):
        rng = np.random.default_rng(900 + i)
        n = 60 * 48000
        x = np.zeros(n)
        if i % 3 == 2:
            v1.F0 = 17500.0
            f = v1.frame("HELLO1", 48000, 0.01)
            x = np.tile(np.concatenate([f, np.zeros(48000)]), 40)[:n]
        y, fs, _ = ch.channel(x, rng, rng.choice([-10.0, 0.0, 10.0, 30.0]), 48000, amp=0.01,
                              babble_db=float(rng.choice([10.0, 20.0, 30.0])))
        p = os.path.join(tmp, f"n{i}.f32"); y.tofile(p)
        jobs.append(dict(id=str(i), decoder="v2", file=p, fs=fs, opts={}))
    man, res = os.path.join(tmp, "m.json"), os.path.join(tmp, "r.json")
    json.dump(dict(jobs=jobs), open(man, "w"))
    subprocess.run(["node", os.path.join(HERE, "run_rx.js"), man, res], check=True)
    out = json.load(open(res))
finally:
    shutil.rmtree(tmp, ignore_errors=True)
msgs = sum(len(r["msgs"]) for r in out["results"])
locks = sum(r["frames"] for r in out["results"])
print(f"{a.minutes} min of noise: {msgs} decoded messages (false positives), "
      f"{locks} preamble locks that reached RS/CRC ({locks / a.minutes:.1f}/min), all rejected" if not msgs else
      f"FALSE POSITIVES: {[r['msgs'] for r in out['results'] if r['msgs']]}")
