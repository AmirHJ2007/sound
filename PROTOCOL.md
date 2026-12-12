# Near-ultrasonic data-over-sound — protocol v2

Chirp spread spectrum (CSS, LoRa-style), one 7-bit symbol per 64 ms chirp, Reed–Solomon
over GF(128), CRC-16.  Reference transmitter: `encode.py`.  Reference receiver: `index.html`
(the code between `==MODEM-BEGIN==` and `==MODEM-END==`).

## 1. Parameters

| Name | Value | Notes |
|---|---|---|
| `F_LOW` | 17650 Hz (default), 17700, 17800 | low edge of the band; receiver must use the same value |
| `BW` | 2000 Hz | band = `F_LOW … F_LOW + BW` |
| `SF` | 7 | bits per chirp |
| `N` | 128 | chips per chirp (= 2^SF) |
| `T` | 64 ms | chirp duration = N / BW; **3072 samples at 48 kHz** |
| `DIP` | 3 ms | amplitude-dip half-width at frequency jumps (section 3) |
| `PRE_UP` | 5 | preamble up-chirps |
| `PRE_DOWN` | 2 | start-of-frame (SFD) down-chirps |
| `NPAR` | 6 | RS parity symbols |
| payload | 1 … 8 bytes | 4–6 bytes recommended (fits in ≤ 1.5 s) |

## 2. Frame

```
| up0 up0 up0 up0 up0 | down down | d[0] d[1] … d[n-1] |
   5 preamble chirps     2 SFD      n = k + 6 data chirps (codeword symbols, whitened)
```

Frames are sent back to back with **no gap** while broadcasting.  Frame length for a payload
of L bytes: k = ceil((19 + 8L) / 7) data symbols, n = k + 6, total 7 + n chirps.

| L (bytes) | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|
| chirps | 17 | 18 | 20 | 21 | 22 | 23 | 24 | 25 |
| frame (s) | 1.088 | 1.152 | 1.280 | 1.344 | 1.408 | 1.472 | 1.536 | 1.600 |

## 3. Chirps

Let τ ∈ [0, T) be the time since the start of the chirp (at 48 kHz: τ = n/48000, n = 0…3071; compute the
wrap with integers, `frac = ((24·v + n) mod 3072) / 3072`, so every implementation wraps on the same sample).  The instantaneous frequency is

* up-chirp with value v (0…127): `f(τ) = F_LOW + BW · frac(v/N + τ/T)`
  (starts at `F_LOW + v·BW/N`, rises to the top, wraps to `F_LOW` at `τ_w = (1 − v/N)·T`, keeps rising)
* down-chirp: `f(τ) = F_LOW + BW · (1 − τ/T)`

where `frac(x) = x − floor(x)`.  The preamble uses up-chirps with v = 0.

**Phase continuity.**  Generate everything with one phase accumulator (NCO) that is never
reset, not even between frames: `phase += 2π·f/fs` per sample, `sample = A · env · sin(phase)`.

**Amplitude dips.**  Wherever the frequency jumps (every chirp boundary, and the wrap point
`τ_w` of an up-chirp with v > 0), the amplitude dips smoothly to zero:

```
d   = min(τ, T − τ)                      // distance to the chirp boundaries
if up-chirp and v > 0: d = min(d, |τ − τ_w|)
env = d < DIP ? 0.5 − 0.5·cos(π·d/DIP) : 1
```

That keeps splatter out of the audible range: energy density is ≥ 45 dB below the in-band
level at 17.0–17.3 kHz and ≥ 60 dB below it under 17 kHz (`F_LOW` = 17650).  The cost is 0.44 dB of signal energy.
At the very start and end of a broadcast, fade the whole signal in/out over 10 ms (raised cosine).

## 4. Payload → symbols

1. **Bits.**  `L−1` as 3 bits, then the payload bytes, then `CRC16` (16 bits), all MSB first.
   CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection, no final xor) is computed over
   the bytes `[L, payload…]`.  Pad with zero bits to a multiple of 7.
2. **Symbols.**  Split into 7-bit symbols, MSB first: `m[0] … m[k−1]`.
3. **Reed–Solomon.**  GF(2^7) with primitive polynomial x^7 + x^3 + 1 (0x89), α = 2.
   Generator `g(x) = ∏_{i=0}^{5} (x − α^i)` = `[1, 63, 16, 76, 36, 77, 11]` (highest degree first).
   Systematic: `c = m[0..k−1] ‖ p[0..5]`, where p is the remainder of `m(x)·x^6 mod g(x)` and
   `m[0]` is the highest-degree coefficient (a shortened RS(127,121) code).
4. **Whitening.**  On-air value `d[i] = (c[i] + W(i)) mod 128` with `W(i) = (89·i + 41) mod 128`.
   (This prevents long runs of the preamble symbol 0.)

Encoder (the LFSR form used in `encode.py`):

```
rem[0..5] = 0
for each m:  fb = m ^ rem[0];  shift rem left by one (rem[5] = 0);
             if fb: for j in 0..5: rem[j] ^= gf_mul(fb, g[j+1])
parity = rem
```

### Test vectors

Payload `"K7Q2XM"` (6 bytes, `F_LOW` irrelevant):

```
CRC16([6,'K','7','Q','2','X','M'])  = 0x2456
m (10 symbols)   = 84 89 93 34 50 44 19 36 69 48
codeword c (16)  = 84 89 93 34 50 44 19 36 69 48  0 57 57 8 98 68
on-air d (16)    = 125 91 56 86 63 18 82 60 54 122 35 53 14 54 105 36
```

Payload bytes `00 C0 FF EE` (4 bytes): CRC 0xA1E2, on-air
`89 8 94 51 123 54 55 88 42 43 80 41 106 47`.

## 5. Receiver (informative — what `index.html` does)

1. Mix to complex baseband at `F_LOW + BW/2`, low-pass (1.5 kHz windowed sinc) and resample
   to exactly 8 kHz (4 samples per chip; works for any input rate, 44.1 and 48 kHz included).
2. **Dechirp + FFT.**  For a 512-sample window: multiply by the conjugate reference up-chirp,
   FFT-512, and fold `X[k] = F[k] + F[k + 384]` (the wrapped part of the chirp) → 128 bins.
   Bin powers are normalised by the window's noise floor (median / ln 2).
3. **Detection.**  Windows every 64 ms; the sum of the last three windows (each clipped to 7)
   must exceed 14 at one bin, and that bin must be within 10 dB of each window's own peak.  The
   bin gives the chirp boundary.
4. **SFD + fine timing.**  Find the two down-chirps after the up-chirps.  Refine the timing
   to ¼ chip by searching ±2 chips for the alignment that concentrates the last two up-chirps
   and both down-chirps in bin 0.
5. **Data.**  For each data chirp keep the 128 normalised bin powers (the *soft* vector).  If the
   preamble shows echoes (extra peaks within ±24 bins of bin 0), the bins are RAKE-combined: an echo
   D chips late lands D bins lower in every chirp, so `Q[v] = Σ w_d·P[v+d]` with weights from the preamble.  The
   hard decision is the argmax; its reliability is the gap between the best and second-best bin.
6. **Decoding.**  Try every payload length whose n matches the symbols collected so far.  RS
   errors-and-erasures decoding with the 0, 2, 4 and 6 least reliable symbols erased.  Accept
   only if the length field, the zero padding and the CRC all check.
7. **Soft combining.**  If a frame fails, its soft vectors are kept.  The next frame is decoded
   alone and also with the bin powers of up to 3 earlier failed frames added (square-law combining).

## 6. ESP32 transmitter sketch (Arduino, I2S at 48 kHz, MAX98357A)

```cpp
const float FS = 48000, BW = 2000, T = 0.064f, DIP = 0.003f, F_LOW = 17650, AMP = 0.8f;
const int N = 128, SPS = 3072;                 // samples per chirp at 48 kHz
float phase = 0;

// kind: 0 = up-chirp with value v, 1 = down-chirp. Writes SPS samples.
// Integer sample arithmetic: 1 chip = SPS/N = 24 samples, the up-chirp wraps at sample (N-v)*24.
void chirp(int kind, int v, int16_t *out) {
  const int CHIP = SPS / N, WRAP = (N - v) * CHIP;
  for (int n = 0; n < SPS; n++) {
    float fr = kind == 0 ? ((v * CHIP + n) % SPS) / (float)SPS : 1.0f - n / (float)SPS;
    phase += 2 * PI * (F_LOW + BW * fr) / FS;
    if (phase > 2 * PI) phase -= 2 * PI;
    int dn = min(n, SPS - n);
    if (kind == 0 && v > 0) dn = min(dn, abs(n - WRAP));
    float d = dn / FS;
    float env = d < DIP ? 0.5f - 0.5f * cosf(PI * d / DIP) : 1.0f;
    out[n] = (int16_t)(AMP * 32767 * env * sinf(phase));
  }
}
// loop forever: 5x chirp(0,0), 2x chirp(1,0), then chirp(0, d[i]) for each on-air symbol;
// write each block with i2s_write().  Never reset `phase`.
```

Build `d[]` once per code with the steps in section 4 (CRC-16, bit packing, RS encode via the
LFSR above with 128-entry exp/log tables, whitening).  The CPU cost is one `sinf` and one
`cosf` per sample, well within an ESP32's budget at 48 kHz.  A 256-entry sine table works too.
Use a tweeter or piezo whose response covers 17.6–19.8 kHz.  Measure the band with the debug
panel (section 7) and choose `F_LOW` where the response is flattest.

## 7. Debug panel

Open "اطلاعات عیب‌یابی" on the page (or add `?debug` to the URL):

* **Band levels**: received level in sixteen 125 Hz slices across the band, from the last
  detected preamble (blue), against the noise floor measured between frames (grey).  This is the
  speaker→mic frequency response, including notches.
* **Symbols**: the last frame's 16–18 hard decisions, coloured by reliability (green > 10 dB,
  yellow > 6 dB, red ≤ 6 dB margin over the second-best bin).
* **FEC**: OK/FAIL, symbols corrected by RS and how many were treated as erasures, number of
  frames soft-combined, and running counts of frames, successes and failures.

## 8. Loyalty payload v1

The café "tap point" (ESP32, `loyalty_tx.ino`) broadcasts an 8-byte payload (frame of 25 chirps, 1.6 s) when the
cashier presses its button.  The receiver page posts the raw bytes to the server, which alone holds the keys.

### 8.1 Layout

| Bytes | Field | Encoding |
|---|---|---|
| 0–1 | cafe ID | uint16 big-endian |
| 2–3 | counter & 0xFFFF | uint16 big-endian (low 16 bits of the device's 32-bit counter) |
| 4–7 | MAC | first 4 bytes of `HMAC-SHA256(key, msg)` |

`msg = 0x01 ‖ cafe ID (2 bytes BE) ‖ full counter (4 bytes BE)` — 7 bytes; `0x01` is the payload version.
Each café has its own random 16-byte key.  The device increments its counter (kept in flash) on every press,
so many counter values are never redeemed.

Test vectors (key = ASCII `key-cafe-0001-!!`, cafe ID 1):

```
counter 1         -> 00 01 00 01 bc 4b 0a 84
counter 2         -> 00 01 00 02 aa e7 ad 88
counter 65535     -> 00 01 ff ff 8a 56 a5 ae
counter 65536     -> 00 01 00 00 52 9d d5 30
counter 65537     -> 00 01 00 01 ef 14 b3 e1
counter 123456789 -> 00 01 cd 15 73 e7 97 90
```

`python3 encode.py --cafe 1 --key 6b65792d636166652d303030312d2121 --counter 65537 out.wav` builds the same
payload and its WAV (`--key -` reads the key from stdin).

### 8.2 Counter reconstruction

The server keeps `last_counter` (uint32) per café: the highest counter ever redeemed.  From the 16 received bits
it takes the 32-bit value with those low bits that is **nearest to `last_counter`**; at exactly 32768 either way the
forward value wins, and a value outside 0 … 2³²−1 is never chosen.  The MAC is checked against that full value.

### 8.3 Acceptance rules

A code is accepted only if all of these hold:

1. the café exists (else `unknown_cafe`);
2. the MAC matches the reconstructed counter, compared in constant time (else `invalid`; if the MAC instead
   matches the same low bits one wrap earlier, i.e. a genuine but very old code, `too_old`);
3. `last_counter − 20 < counter ≤ last_counter + 32767` (below: `too_old`).  The 20-code backward window
   lets two customers redeem out of order; the forward window allows long runs of unredeemed presses;
4. the counter has not been redeemed before (else `already_used`);
5. the user has had no stamp at this café within `STAMP_INTERVAL_SEC` (default 3600 s; else `rate_limited`,
   and the code is **not** consumed).

On success, in one `BEGIN IMMEDIATE` transaction: the counter is recorded as used,
`last_counter = max(last_counter, counter)`, and a stamp is recorded for the user.  Concurrent submissions of one
code (even to several server processes sharing the database) therefore give exactly one stamp.  Used counters at
or below `last_counter − 20` are deleted, because rule 3 already rejects them: at most 20 are kept per café.

Before any key is touched, a user or IP with `INVALID_MAX` (default 10) failed attempts (bad MAC, malformed
payload, unknown café) within `INVALID_WINDOW_SEC` (default 900 s) gets `rate_limited`.  With a 32-bit MAC this
makes online guessing hopeless (about 10 guesses per 15 min per IP against 2³² values).

### 8.4 HTTP API

`POST /api/redeem` with `{"payload": "<16 hex digits>"}` and, if the client has one,
`Authorization: Bearer <user token>`.  A request without a known token creates an anonymous user and the response
carries `user_token` (the page keeps it in localStorage; the server stores only its SHA-256).  New users are
limited per IP (`NEW_USER_MAX` per `NEW_USER_WINDOW_SEC`).

| `result` | HTTP | Extra fields |
|---|---|---|
| `ok` | 200 | `cafe_id`, `cafe_name`, `counter` (full 32-bit), `stamps` (this user's total at the café) |
| `invalid` | 422 | — |
| `already_used` | 409 | `cafe_id`, `cafe_name` |
| `too_old` | 410 | `cafe_id`, `cafe_name` |
| `rate_limited` | 429 | `reason` (`stamp`, `invalid`, `new_user`), `retry_after` (s; also the `Retry-After` header) |
| `unknown_cafe` | 404 | `cafe_id` |

### 8.5 Keys and device resets

Keys live only in the server's SQLite database, which must be outside the repository (`LOYALTY_DB`, default
`~/.cafe-loyalty/loyalty.db`; the server refuses a path inside the repo).  They are never sent to clients or logged.
`node src/admin.ts create --name …` makes a key with `crypto.randomBytes` and prints the `CAFE_ID`/`KEY` lines
for the firmware once.  If a device's flash is wiped, its counter restarts: `admin.ts resync --cafe ID` sets
`last_counter` back to 0.  Codes broadcast before the wipe with counters up to 32767 then become valid again, so if
anyone may have recorded them, use `admin.ts rotate-key --cafe ID` instead (new key, counter 0, re-flash).

**Inherent limit.**  The broadcast is a bearer code: anyone in range with the page open can redeem it before the
intended customer.  The per-user interval caps how many stamps one person can collect this way, but cannot prevent it.
