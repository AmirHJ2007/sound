"""Simple near-ultrasonic MFSK encoder -> 16-bit WAV.

Usage: python3 encode.py MESSAGE out.wav [amp=0.8] [rate=48000] [repeats=10] [noise=0] [start_hz=18000]
Tones run from start_hz to start_hz+1600 Hz.

Frame: START tone, then nibbles of [len, data..., crc8], each nibble one tone.
Tones have raised-cosine ramps (no clicks) and silent gaps between them.
Must stay in sync with the decoder in index.html.
"""
import sys, wave
import numpy as np

STEP, NT = 100.0, 17
F0 = 18000.0          # tone 0 = START, tones 1..16 = nibble 0..15
TONE, GAP, START, RAMP = 0.050, 0.040, 0.120, 0.010


def crc8(data: bytes) -> int:
    c = 0
    for b in data:
        c ^= b
        for _ in range(8):
            c = ((c << 1) ^ 0x07) & 0xFF if c & 0x80 else (c << 1) & 0xFF
    return c


def tone(f, dur, fs, amp):
    n = int(round(dur * fs))
    t = np.arange(n) / fs
    x = np.sin(2 * np.pi * f * t)
    r = int(round(RAMP * fs))
    env = np.ones(n)
    ramp = 0.5 - 0.5 * np.cos(np.pi * np.arange(r) / r)
    env[:r] = ramp
    env[-r:] = ramp[::-1]
    return amp * x * env


def frame(msg: str, fs: int, amp: float):
    data = msg.encode("utf-8")
    assert 1 <= len(data) <= 32
    body = bytes([len(data)]) + data
    body += bytes([crc8(body)])
    nibbles = []
    for b in body:
        nibbles += [b >> 4, b & 15]
    gap = np.zeros(int(round(GAP * fs)))
    parts = [tone(F0, START, fs, amp), gap]
    for nb in nibbles:
        parts += [tone(F0 + STEP * (nb + 1), TONE, fs, amp), gap]
    return np.concatenate(parts)


def main():
    msg = sys.argv[1]
    out = sys.argv[2]
    amp = float(sys.argv[3]) if len(sys.argv) > 3 else 0.8
    fs = int(sys.argv[4]) if len(sys.argv) > 4 else 48000
    reps = int(sys.argv[5]) if len(sys.argv) > 5 else 10
    noise = float(sys.argv[6]) if len(sys.argv) > 6 else 0.0
    global F0
    F0 = float(sys.argv[7]) if len(sys.argv) > 7 else 18000.0
    f = frame(msg, fs, amp)
    sil = np.zeros(int(fs * 1.0))
    x = np.concatenate([np.zeros(int(fs * 0.5))] + [np.concatenate([f, sil]) for _ in range(reps)])
    if noise:
        rng = np.random.default_rng(1)
        x = x + noise * rng.standard_normal(len(x))
    x = np.clip(x, -1, 1)
    with wave.open(out, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(fs)
        w.writeframes((x * 32767).astype("<i2").tobytes())
    print(f"frame {len(f)/fs:.2f}s, total {len(x)/fs:.1f}s, peak {np.abs(x).max():.2f}")


if __name__ == "__main__":
    main()
