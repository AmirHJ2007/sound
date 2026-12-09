"""Turns results.json (from bench.py) into markdown tables.   python3 report.py [results.json]"""
import json, os, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "results.json")))
ORDER = ["v1 baseline (MFSK)", "v2 no FEC (CRC only)", "v2 RS hard-decision", "v2 RS + erasures (soft)", "v2 soft + combining"]


def snr_at(xs, ys, target):
    """Lowest SNR from which the curve stays >= target (linear interpolation)."""
    xs, ys = np.array(xs), np.array(ys)
    ok = ys >= target
    if not ok[-1]:
        return None
    i = len(ys) - 1
    while i > 0 and ok[i - 1]:
        i -= 1
    if i == 0:
        return f"<= {xs[0]:g}"
    x0, x1, y0, y1 = xs[i - 1], xs[i], ys[i - 1], ys[i]
    return f"{x0 + (target - y0) / (y1 - y0) * (x1 - x0):.1f}"


def table(mode, metric, label, fmt):
    names = [n for n in ORDER if n in d[mode]]
    snrs = sorted({float(s) for n in names for s in d[mode][n]})
    out = [f"| {label} | " + " | ".join(f"{s:+g}" for s in snrs) + " |",
           "|---|" + "---|" * len(snrs)]
    for n in names:
        out.append(f"| {n} | " + " | ".join(fmt(metric(d[mode][n][f'{s:g}'])) for s in snrs) + " |")
    return "\n".join(out), names, snrs


succ = lambda r: np.mean([t is not None for t, _ in r])
within = lambda T: (lambda r: np.mean([t is not None and t <= T for t, _ in r]))
pct = lambda v: f"{100 * v:.0f}%"


def median_ttfd(r):
    ts = sorted([t if t is not None else np.inf for t, _ in r])
    m = ts[len(ts) // 2]
    return "—" if not np.isfinite(m) else f"{m:.1f}s"


lines = []
t, names, snrs = table("single", succ, "Single-frame success vs SNR (dB)", pct)
lines += ["### Single frame (one transmission, no repeats)", "", t, ""]
t, _, _ = table("stream", within(3.0), "Decoded within 3 s vs SNR (dB)", pct)
lines += ["### Continuous broadcast: decoded within 3 s of opening the page", "", t, ""]
t, _, _ = table("stream", within(8.0), "Decoded within 8 s vs SNR (dB)", pct)
lines += ["### Continuous broadcast: decoded within 8 s", "", t, ""]
t, _, _ = table("stream", median_ttfd, "Median time-to-first-decode vs SNR (dB)", lambda v: v)
lines += ["### Continuous broadcast: median time to first decode", "", t, ""]

lines += ["### Summary", "", "| Receiver | SNR for 90% single-frame success | SNR for 95% decoded within 3 s | SNR for 95% within 8 s | false decodes |",
          "|---|---|---|---|---|"]
for n in ORDER:
    s1 = snr_at(snrs, [succ(d["single"][n][f"{s:g}"]) for s in snrs], 0.9) if n in d["single"] else "n/a"
    st = d["stream"].get(n)
    s2 = snr_at(snrs, [within(3.0)(st[f"{s:g}"]) for s in snrs], 0.95) if st else "n/a"
    s3 = snr_at(snrs, [within(8.0)(st[f"{s:g}"]) for s in snrs], 0.95) if st else "n/a"
    fp = sum(b for m in ("single", "stream") if n in d[m] for r in d[m][n].values() for _, b in r)
    tot = sum(len(r) for m in ("single", "stream") if n in d[m] for r in d[m][n].values())
    lines.append(f"| {n} | {s1 or '> max'} dB | {s2 or '> max'} dB | {s3 or '> max'} dB | {fp} / {tot} trials |")
lines += ["", f"Receiver CPU in node: {d['cpu']:.1f} s for {d['audio']:.0f} s of audio "
          f"({100 * d['cpu'] / d['audio']:.2f}% of real time, all variants)."]
print("\n".join(lines))
