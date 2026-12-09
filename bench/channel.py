"""Acoustic channel simulator for near-ultrasonic speaker -> phone-mic links (numpy only).

Signal chain (each stage seeded from one RNG, so a trial is reproducible):
  tx WAV (48 kHz)
  -> frequency-selective response: random tilt +-8 dB across 17.5-19.8 kHz, plus 1-3
     notches 10-20 dB deep and 80-300 Hz wide; roll-off above 20 kHz.  Normalised so the
     mean power gain over 17.5-19.8 kHz is 0 dB.
  -> room / multipath: direct path + 3-5 early reflections (0.3-8 ms) + exponential tail
     (RT60 0.1-0.35 s, ~12 dB below the direct path)
  -> receiver clock: resample to 44.1 or 48 kHz with a +-50 ppm clock offset
  -> additive noise: white (sets the SNR) + café babble (+20 dB above the signal overall)
  -> mild clipping (the loudest 0-3 dB of peaks are cut)

SNR convention: a full-amplitude sine at the transmitter's peak amplitude A versus the
noise power inside 17.5-19.8 kHz.  Both protocols are driven at the same A (the same
speaker limit), so SNRs are directly comparable.
"""
import numpy as np

BAND = (17500.0, 19800.0)


def _fir_from_response(freqs, gains_db, fs, ntaps=1023):
    nfft = 8192
    f = np.fft.rfftfreq(nfft, 1 / fs)
    g = 10 ** (np.interp(f, freqs, gains_db) / 20)
    h = np.fft.irfft(g, nfft)
    h = np.roll(h, ntaps // 2)[:ntaps] * np.hanning(ntaps)
    return h


def _fftconv(x, h):
    n = len(x) + len(h) - 1
    nf = 1 << (n - 1).bit_length()
    return np.fft.irfft(np.fft.rfft(x, nf) * np.fft.rfft(h, nf), nf)[:n]


def random_response(rng, fs, depth=(10, 20), nnotch=(1, 3)):
    """Returns (fir, freqs, gains_db)."""
    fr = np.linspace(0, fs / 2, 2401)
    lo, hi = BAND
    tilt = rng.uniform(-8, 8)
    g = tilt * (np.clip(fr, lo, hi) - (lo + hi) / 2) / (hi - lo)
    for _ in range(rng.integers(nnotch[0], nnotch[1] + 1)):
        fc = rng.uniform(lo, hi)
        w = rng.uniform(80, 300)
        g -= rng.uniform(*depth) * np.exp(-0.5 * ((fr - fc) / (w / 2.355)) ** 2)
    g -= np.where(fr > 20000, (fr - 20000) / 1000 * 12, 0)
    m = (fr >= lo) & (fr <= hi)
    g -= 10 * np.log10(np.mean(10 ** (g[m] / 10)))
    return _fir_from_response(fr, g, fs), fr, g


def room_ir(rng, fs):
    n = int(0.45 * fs)
    h = np.zeros(n)
    h[0] = 1.0
    for _ in range(rng.integers(3, 6)):
        d = int(rng.uniform(0.3e-3, 8e-3) * fs)
        h[d] += rng.uniform(0.15, 0.5) * rng.choice([-1, 1])
    rt60 = rng.uniform(0.1, 0.35)
    t = np.arange(n) / fs
    tail = rng.standard_normal(n) * np.exp(-6.91 * t / rt60)
    tail[: int(0.005 * fs)] = 0
    tail *= np.sqrt(10 ** (-12 / 10) / np.sum(tail ** 2))
    return h + tail


def resample(x, fs_in, fs_out, half=24):
    """Windowed-sinc resampling to an arbitrary (non-rational) rate."""
    ratio = fs_in / fs_out
    nout = int((len(x) - 2 * half) / ratio)
    cut = min(1.0, 1 / ratio) * 0.97
    xp = np.concatenate([np.zeros(half), x, np.zeros(half + 1)])
    out = np.empty(nout)
    j = np.arange(-half + 1, half + 1)
    win_n = 2 * half
    for s in range(0, nout, 20000):
        t = (np.arange(s, min(nout, s + 20000)) * ratio) + half
        i0 = np.floor(t).astype(int)
        fr = t - i0
        tau = fr[:, None] - j[None, :]
        k = cut * np.sinc(cut * tau) * (0.42 + 0.5 * np.cos(np.pi * tau / half) + 0.08 * np.cos(2 * np.pi * tau / half))
        out[s:s + len(t)] = np.sum(xp[i0[:, None] + j[None, :]] * k, axis=1)
    return out


def babble(rng, n, fs, talkers=6):
    """Café babble: speech-shaped noise bursts with syllabic modulation, plus fricatives
    and cup/plate clinks (short broadband transients that do reach 17-20 kHz)."""
    t = np.arange(n) / fs
    f = np.fft.rfftfreq(n, 1 / fs)
    # long-term speech spectrum: flat to 500 Hz, then -9 dB/oct, floor at -55 dB
    shape_db = np.maximum(-9 * np.log2(np.maximum(f, 500) / 500), -55)
    out = np.zeros(n)
    for _ in range(talkers):
        w = np.fft.irfft(np.fft.rfft(rng.standard_normal(n)) * 10 ** (shape_db / 20), n)
        rate = rng.uniform(3, 6)
        env = np.clip(np.sin(2 * np.pi * rate * t + rng.uniform(0, 6.3)) + rng.uniform(-0.2, 0.6), 0, None)
        env *= (rng.random(int(n / fs) + 2)[(t).astype(int)] > 0.25)
        out += w * env / (np.std(w) + 1e-12)
    # fricatives: high-passed noise bursts, ~ -25 dB re talkers, -6 dB/oct above 4 kHz
    fr_db = np.where(f < 3000, -60, -6 * np.log2(np.maximum(f, 4000) / 4000))
    fric = np.fft.irfft(np.fft.rfft(rng.standard_normal(n)) * 10 ** (fr_db / 20), n)
    gate = np.zeros(n)
    for _ in range(int(n / fs * 3)):
        a = rng.integers(0, n); L = int(rng.uniform(0.05, 0.15) * fs)
        gate[a:a + L] = np.hanning(min(L, n - a))
    out += 0.06 * np.std(out) * fric * gate / (np.std(fric) + 1e-12)
    # clinks: decaying high-frequency resonances, a few per second
    for _ in range(int(n / fs * 1.5)):
        a = rng.integers(0, n); L = int(0.08 * fs)
        tt = np.arange(min(L, n - a)) / fs
        ring = sum(np.sin(2 * np.pi * rng.uniform(3000, 19000) * tt) for _ in range(4))
        out[a:a + len(tt)] += rng.uniform(0.04, 0.15) * np.std(out) * ring * np.exp(-tt / 0.012)
    return out / np.std(out)


def channel(x, rng, snr_db, fs_tx=48000, fs_rx=None, babble_db=20.0, amp=1.0,
            clip=True, ppm=50.0, notch_depth=(10, 20)):
    """Apply the full channel to transmitter samples x (at fs_tx).  amp is the peak
    amplitude the transmitter used (SNR reference).  Returns (y, fs_rx, info)."""
    if fs_rx is None:
        fs_rx = int(rng.choice([44100, 48000]))
    h, fr, g = random_response(rng, fs_tx, notch_depth)
    y = _fftconv(x, h)[len(h) // 2: len(h) // 2 + len(x)]
    y = _fftconv(y, room_ir(rng, fs_tx))[: len(x)]
    off = rng.uniform(-ppm, ppm) * 1e-6
    y = resample(y, fs_tx, fs_rx * (1 + off))
    n = len(y)
    p_ref = amp ** 2 / 2
    sigma = np.sqrt(p_ref / 10 ** (snr_db / 10) * (fs_rx / 2) / (BAND[1] - BAND[0]))
    y = y + sigma * rng.standard_normal(n)
    if babble_db is not None:
        y = y + np.sqrt(p_ref) * 10 ** (babble_db / 20) * babble(rng, n, fs_rx)
    if clip:
        c = np.max(np.abs(y)) * 10 ** (-rng.uniform(0, 3) / 20)
        y = np.clip(y, -c, c)
    return y.astype(np.float32), fs_rx, dict(ppm=off * 1e6, gains=(fr, g))
