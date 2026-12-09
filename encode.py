"""Near-ultrasonic chirp (CSS) encoder -> 16-bit WAV.  Protocol v2, see PROTOCOL.md.

Usage: python3 encode.py MESSAGE out.wav [amp=0.8] [rate=48000] [repeats=10] [noise=0] [start_hz=17650]

  MESSAGE   1..8 bytes of UTF-8 text (or hex:0a1b2c3d for raw bytes)
  amp       peak amplitude 0..1
  rate      WAV sample rate (48000 recommended; 44100 works)
  repeats   frames sent back to back (continuous broadcast, no gaps)
  noise     white-noise std added for testing (0 = none)
  start_hz  low edge of the 2 kHz chirp band: 17600 .. 17800 (receiver must match)

Frame = 5 up-chirps + 2 down-chirps + RS(n, n-6) codeword over GF(128), one 7-bit
symbol per 64 ms chirp.  The synthesis is a phase-continuous NCO, so it ports
directly to an ESP32 (see PROTOCOL.md section 6).
"""
import sys, wave
import numpy as np

BW = 2000.0               # chirp bandwidth, Hz
SF = 7                    # bits per chirp
N = 1 << SF               # 128 chips per chirp
TSYM = N / BW             # 64 ms per chirp
PRE_UP, PRE_DOWN = 5, 2   # preamble up-chirps, SFD down-chirps
NPAR = 6                  # RS parity symbols
MAXLEN = 8                # max payload bytes
RAMP = 0.010              # fade in/out of a whole transmission, s
DIP = 0.003               # raised-cosine amplitude dip half-width at every frequency jump, s
F_LOW_DEFAULT = 17650.0

# ---- GF(2^7), primitive polynomial x^7 + x^3 + 1 ----
GF_EXP = [0] * 254
GF_LOG = [0] * 128
_x = 1
for _i in range(127):
    GF_EXP[_i] = _x
    GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x80:
        _x ^= 0x89
for _i in range(127, 254):
    GF_EXP[_i] = GF_EXP[_i - 127]


def gmul(a, b):
    return 0 if a == 0 or b == 0 else GF_EXP[GF_LOG[a] + GF_LOG[b]]


def rs_generator(npar=NPAR):
    """g(x) = prod_{i=0}^{npar-1} (x - a^i), highest degree first, monic."""
    g = [1]
    for i in range(npar):
        g = g + [0]
        for j in range(len(g) - 1, 0, -1):
            g[j] ^= gmul(g[j - 1], GF_EXP[i])
    return g


def rs_encode(msg, npar=NPAR):
    """Systematic: returns msg + parity (remainder of msg(x) * x^npar mod g(x))."""
    g = rs_generator(npar)
    rem = [0] * npar
    for m in msg:
        fb = m ^ rem[0]
        rem = rem[1:] + [0]
        if fb:
            for j in range(npar):
                rem[j] ^= gmul(fb, g[j + 1])
    return list(msg) + rem


def crc16(data):
    """CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, no reflection, no xor-out."""
    c = 0xFFFF
    for b in data:
        c ^= b << 8
        for _ in range(8):
            c = ((c << 1) ^ 0x1021) & 0xFFFF if c & 0x8000 else (c << 1) & 0xFFFF
    return c


def whiten(i):
    return (i * 89 + 41) & 127


def n_data_symbols(length):
    return -(-(3 + 8 * length + 16) // 7)          # ceil(bits / 7)


def frame_symbols(payload: bytes):
    """Payload bytes -> list of on-air data-chirp values (0..127)."""
    L = len(payload)
    assert 1 <= L <= MAXLEN, "payload must be 1..8 bytes"
    crc = crc16(bytes([L]) + payload)
    bits = format(L - 1, "03b") + "".join(f"{b:08b}" for b in payload) + f"{crc:016b}"
    bits += "0" * (-len(bits) % 7)
    data = [int(bits[i:i + 7], 2) for i in range(0, len(bits), 7)]
    cw = rs_encode(data)
    return [(c + whiten(i)) & 127 for i, c in enumerate(cw)]


def frame_plan(payload: bytes):
    """[(kind, value)] for one frame; kind 'u' = up-chirp with cyclic shift value, 'd' = down-chirp."""
    return [("u", 0)] * PRE_UP + [("d", 0)] * PRE_DOWN + [("u", v) for v in frame_symbols(payload)]


def synth(plan, fs, f_low=F_LOW_DEFAULT, amp=0.8):
    """Phase-continuous chirp synthesis (one NCO; no phase jumps anywhere).

    The amplitude dips smoothly to 0 (raised cosine, +-DIP) at every instantaneous
    frequency jump: chirp boundaries and the wrap point inside each shifted up-chirp.
    That keeps spectral splatter out of the audible range (< -45 dB below 17.3 kHz)."""
    sps = TSYM * fs                                         # samples per chirp (3072 at 48 kHz)
    starts = np.round(np.arange(len(plan) + 1) * sps).astype(int)
    n = starts[-1]
    k = np.repeat(np.arange(len(plan)), np.diff(starts))
    nn = (np.arange(n) - starts[k]).astype(float)           # sample index inside the chirp
    up = np.array([p[0] == "u" for p in plan])[k]
    val = np.array([p[1] for p in plan], dtype=float)[k]
    # integer sample arithmetic (24 samples per chip at 48 kHz) so ports can match bit-exactly
    frac_up = np.mod(val * (sps / N) + nn, sps) / sps
    frac_dn = 1.0 - nn / sps
    f = f_low + BW * np.where(up, frac_up, frac_dn)
    phase = 2 * np.pi * np.cumsum(f) / fs
    d = np.minimum(nn, sps - nn) / fs                       # time to chirp boundary
    tw = (N - val) * (sps / N)                              # wrap sample of up-chirp
    d = np.where(up & (val > 0), np.minimum(d, np.abs(nn - tw) / fs), d)
    env = np.where(d < DIP, 0.5 - 0.5 * np.cos(np.pi * d / DIP), 1.0)
    return amp * env * np.sin(phase)


def parse_message(msg: str) -> bytes:
    return bytes.fromhex(msg[4:]) if msg.startswith("hex:") else msg.encode("utf-8")


def transmission(payload: bytes, fs=48000, amp=0.8, repeats=10, f_low=F_LOW_DEFAULT,
                 lead=0.5, tail=0.5):
    x = synth(frame_plan(payload) * repeats, fs, f_low, amp)
    r = int(round(RAMP * fs))
    ramp = 0.5 - 0.5 * np.cos(np.pi * np.arange(r) / r)
    x[:r] *= ramp
    x[-r:] *= ramp[::-1]
    return np.concatenate([np.zeros(int(fs * lead)), x, np.zeros(int(fs * tail))])


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    payload = parse_message(sys.argv[1])
    out = sys.argv[2]
    amp = float(sys.argv[3]) if len(sys.argv) > 3 else 0.8
    fs = int(sys.argv[4]) if len(sys.argv) > 4 else 48000
    reps = int(sys.argv[5]) if len(sys.argv) > 5 else 10
    noise = float(sys.argv[6]) if len(sys.argv) > 6 else 0.0
    f_low = float(sys.argv[7]) if len(sys.argv) > 7 else F_LOW_DEFAULT
    if not 17600 <= f_low <= 17800:
        sys.exit("start_hz must be 17600..17800 (band must stay inside 17.6-19.8 kHz)")
    x = transmission(payload, fs, amp, reps, f_low)
    if noise:
        x = x + noise * np.random.default_rng(1).standard_normal(len(x))
    x = np.clip(x, -1, 1)
    with wave.open(out, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(fs)
        w.writeframes((x * 32767).astype("<i2").tobytes())
    nsym = PRE_UP + PRE_DOWN + n_data_symbols(len(payload)) + NPAR
    print(f"{len(payload)} bytes, frame {nsym} chirps = {nsym * TSYM:.3f}s, "
          f"band {f_low:.0f}-{f_low + BW:.0f} Hz, total {len(x)/fs:.1f}s, peak {np.abs(x).max():.2f}")


if __name__ == "__main__":
    main()
