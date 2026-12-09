"""Modulation comparison with genie timing (perfect symbol sync), same channel as bench.py
but without resampling, so only the waveform's robustness is compared.

  python3 modcompare.py [--realisations 12] [--symbols 200]

Every scheme is driven at the same peak amplitude and judged on symbol error rate (SER).
A symbol carries `bits` bits; "SNR @ SER 10%" is interpolated from the curve.
"""
import argparse, os, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import channel as ch  # noqa: E402

FS = 48000


def nco(freq, env):
    return env * np.sin(2 * np.pi * np.cumsum(freq) / FS)


def raised(n, r):
    e = np.ones(n)
    k = 0.5 - 0.5 * np.cos(np.pi * np.arange(r) / r)
    e[:r] = k; e[-r:] = k[::-1]
    return e


class MFSK:
    def __init__(self, name, tones, tsym, gap=0.0, ramp=0.0, norm=False, hann=False):
        self.name, self.tones, self.T, self.gap, self.ramp, self.norm, self.hann = name, np.array(tones), tsym, gap, ramp, norm, hann
        self.M = len(tones); self.bits = np.log2(self.M)
        self.L = int(round(tsym * FS)); self.G = int(round(gap * FS))

    def tx(self, syms):
        f, e = [], []
        for s in syms:
            f.append(np.full(self.L, self.tones[s])); e.append(raised(self.L, int(self.ramp * FS)) if self.ramp else np.ones(self.L))
            if self.G:
                f.append(np.full(self.G, self.tones[s])); e.append(np.zeros(self.G))
        return nco(np.concatenate(f), np.concatenate(e))

    def rx(self, y, n):
        step = self.L + self.G
        seg = np.stack([y[i * step: i * step + self.L] for i in range(n)])
        w = np.hanning(self.L) if self.hann else np.ones(self.L)
        t = np.arange(self.L) / FS
        B = np.exp(-2j * np.pi * self.tones[None, :] * t[:, None]) * w[:, None]
        P = np.abs(seg @ B) ** 2
        if self.norm:                      # per-tone adaptive normalisation (gain + noise floor estimate)
            P = P / P.mean(axis=0, keepdims=True)
        return P.argmax(axis=1)


class CSS:
    def __init__(self, name, sf, bw=2000.0, flow=17650.0, dip=0.003):
        self.name, self.N, self.bw, self.flow, self.dip = name, 1 << sf, bw, flow, dip
        self.T = self.N / bw; self.L = int(round(self.T * FS)); self.bits = sf
        t = np.arange(self.L) / FS
        frac = np.mod(np.arange(self.N)[:, None] / self.N + t[None, :] / self.T, 1.0)
        f = flow + bw * frac
        ph = 2 * np.pi * np.cumsum(f, axis=1) / FS
        self.ref = np.exp(-1j * ph).T                         # L x N matched filters

    def tx(self, syms):
        t = np.arange(self.L) / FS
        fr, en = [], []
        for v in syms:
            frac = np.mod(v / self.N + t / self.T, 1.0)
            fr.append(self.flow + self.bw * frac)
            d = np.minimum(t, self.T - t)
            if v: d = np.minimum(d, np.abs(t - (1 - v / self.N) * self.T))
            en.append(np.where(d < self.dip, 0.5 - 0.5 * np.cos(np.pi * d / self.dip), 1.0))
        return nco(np.concatenate(fr), np.concatenate(en))

    def rx(self, y, n):
        seg = np.stack([y[i * self.L:(i + 1) * self.L] for i in range(n)])
        return (np.abs(seg @ self.ref) ** 2).argmax(axis=1)


SCHEMES = [
    MFSK("MFSK-16, 50 ms tone + 40 ms gap (v1)", 17500 + 100 * np.arange(1, 17), 0.050, 0.040, 0.010, hann=True),
    MFSK("MFSK-16, 64 ms, no gaps", 17650 + 100 * np.arange(16), 0.064),
    MFSK("MFSK-16, 64 ms + per-tone normalisation", 17650 + 100 * np.arange(16), 0.064, norm=True),
    MFSK("8-FSK 285 Hz spacing, 64 ms + normalisation", 17650 + 2000 / 7 * np.arange(8), 0.064, norm=True),
    CSS("Chirp SF6 (32 ms, 2 kHz)", 6),
    CSS("Chirp SF7 (64 ms, 2 kHz)  <- v2", 7),
]


def run_scheme(args):
    sc, snrs, nreal, nsym, amp = args
    ser = []
    for snr in snrs:
        err = tot = 0
        for r in range(nreal):
            rng = np.random.default_rng(1000 * r + 7)
            syms = rng.integers(0, sc.M if isinstance(sc, MFSK) else sc.N, nsym)
            x = np.concatenate([amp * sc.tx(syms), np.zeros(FS // 10)])
            crng = np.random.default_rng(5000 + r * 31 + int(snr + 50))
            y, _, _ = ch.channel(x, crng, snr, FS, fs_rx=FS, amp=amp, ppm=0.0)
            err += np.sum(sc.rx(y.astype(float), nsym) != syms); tot += nsym
        ser.append(err / tot)
    return np.array(ser)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--realisations", type=int, default=12)
    ap.add_argument("--symbols", type=int, default=200)
    a = ap.parse_args()
    snrs = np.arange(-18, 19, 3)
    amp = 0.01
    rows = []
    from multiprocessing import Pool
    with Pool(min(len(SCHEMES), os.cpu_count())) as pool:
        sers = pool.map(run_scheme, [(sc, snrs, a.realisations, a.symbols, amp) for sc in SCHEMES])
    for sc, ser in zip(SCHEMES, sers):
        ser = np.array(ser)
        i = np.where(ser <= 0.10)[0]
        s10 = np.nan
        if len(i) and i[0] > 0:
            j = i[0]; s10 = np.interp(np.log(0.10), [np.log(ser[j]), np.log(ser[j - 1])], [snrs[j], snrs[j - 1]]) if ser[j] > 0 else snrs[j]
        rate = sc.bits / (sc.T + getattr(sc, "gap", 0.0))
        rows.append((sc.name, sc.bits, rate, s10, ser))
        print(f"{sc.name:48s} {sc.bits:.0f} bit  {rate:5.1f} bit/s  SNR@SER10% {s10:6.1f} dB  " +
              " ".join(f"{v:.2f}" for v in ser), flush=True)
    print("SNR grid:", " ".join(f"{s:+d}" for s in snrs))


if __name__ == "__main__":
    main()
