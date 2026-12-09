"""Writes the WAVs used by e2e_chrome.js (simulated microphone input)."""
import os, sys, wave
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE); sys.path.insert(0, os.path.join(HERE, '..'))
import channel as ch, encode as v2, legacy_encode as v1

AMP = 0.02
def write(path, y, fs):
    y = np.asarray(y, float)
    y = y / max(1.0, np.max(np.abs(y)) / 0.9)
    with wave.open(path, 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(fs)
        w.writeframes((np.clip(y, -1, 1) * 32767).astype('<i2').tobytes())

def broadcast(msg, snr, fs_rx, seed, secs=14.0, start=0.6):
    x = v2.transmission(msg.encode(), 48000, AMP, 12, 17650, 0, 0)
    x = x[int(start * 48000): int((start + secs) * 48000)]
    x = np.concatenate([np.zeros(48000), x])           # 1 s of room noise before the beacon is heard
    y, fs, _ = ch.channel(x, np.random.default_rng(seed), snr, 48000, fs_rx=fs_rx, amp=AMP)
    return y, fs

out = sys.argv[1]
os.makedirs(out, exist_ok=True)
y, fs = broadcast('CAFE42', 0.0, 48000, 11); write(f'{out}/sig_0dB_48k.wav', y, fs)
y, fs = broadcast('K7Q2XM', -6.0, 44100, 12); write(f'{out}/sig_m6dB_44k.wav', y, fs)
y, fs = broadcast('Z9W3PT', -12.0, 48000, 13); write(f'{out}/sig_m12dB_48k.wav', y, fs)
# 60 s of cafe noise only (white + babble + clinks + clipping)
y, fs, _ = ch.channel(np.zeros(61 * 48000), np.random.default_rng(14), 0.0, 48000, fs_rx=48000, amp=AMP)
write(f'{out}/noise_60s.wav', y, fs)
# 60 s of noise plus a *foreign* ultrasonic beacon (the old v1 MFSK protocol), must not decode either
v1.F0 = 17500.0
f = v1.frame('HELLO1', 48000, AMP); per = np.concatenate([f, np.zeros(48000)])
x = np.tile(per, 30)[: 61 * 48000]
y, fs, _ = ch.channel(x, np.random.default_rng(15), 10.0, 48000, fs_rx=48000, amp=AMP)
write(f'{out}/foreign_v1_60s.wav', y, fs)
print('wrote WAVs to', out)
