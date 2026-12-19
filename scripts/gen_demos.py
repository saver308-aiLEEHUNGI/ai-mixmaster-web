#!/usr/bin/env python3
"""AI MIX MASTERING 랜딩 Before/After 샘플 데모 3곡 생성 스크립트 (합성 · 저작권 자유).
- before: 원음(작은 음량·먹먹한 톤·들쭉날쭉한 다이내믹)
- after : -14.0 LUFS / -1.0 dBTP 스트리밍 마스터링 (30Hz 하이패스 · 300Hz 정리 · 3.2k/10.5k 보강 · 컴프 · 리미터)
결과: public/demos/{kpop,ballad,pophiphop}_{before,after}.mp3 (+ raw WAV는 임시 폴더)
"""
import os, subprocess, sys, wave, tempfile
import numpy as np
from scipy import signal

SR = 44100
OUT = os.path.join(os.path.dirname(__file__), "..", "public", "demos")
os.makedirs(OUT, exist_ok=True)
rng = np.random.default_rng(20261219)


def note_hz(midi):
    return 440.0 * 2 ** ((midi - 69) / 12)


def env(n, a=0.005, d=0.2, s=0.6, r=0.05, dur=None):
    t = np.arange(n) / SR
    d = (dur if dur is not None else n / SR)
    e = np.zeros(n)
    atk = np.clip(t / max(a, 1e-4), 0, 1)
    rel_start = max(d - r, 0)
    rel = np.clip((d - t) / max(r, 1e-4), 0, 1)
    dec = np.exp(-np.clip(t - a, 0, None) / max(d / 3.0, 1e-3))
    e = atk * rel * (s + (1 - s) * dec)
    return e


def synth_tone(freq, dur, kind="saw", a=0.005, d=0.2, s=0.6, r=0.05, detune=0.0, bright=1.0):
    n = int(dur * SR)
    t = np.arange(n) / SR
    out = np.zeros(n)
    for det in ([0.0] if detune == 0 else [-detune, 0.0, detune]):
        f = freq * (1 + det / 1200.0)
        ph = 2 * np.pi * f * t
        if kind == "sine":
            out += np.sin(ph)
        elif kind == "saw":
            k = 8
            for h in range(1, k + 1):
                if h * f > SR * 0.45:
                    break
                out += (1.0 / h) * np.sin(h * ph) * (bright ** (h - 1))
        elif kind == "square":
            for h in range(1, 8, 2):
                if h * f > SR * 0.45:
                    break
                out += (1.0 / h) * np.sin(h * ph)
        elif kind == "tri":
            for i, h in enumerate(range(1, 8, 2)):
                out += ((-1) ** i) * (1.0 / (h * h)) * np.sin(h * ph)
    out /= max(1, 1 if detune == 0 else 3)
    return out * env(n, a, d, s, r)


def add(buf, start_s, sig, gain=1.0, pan=0.0):
    i = int(start_s * SR)
    if i >= buf.shape[0]:
        return
    n = min(len(sig), buf.shape[0] - i)
    l = np.sqrt((1 - pan) / 2) * gain
    r = np.sqrt((1 + pan) / 2) * gain
    buf[i:i + n, 0] += sig[:n] * l * 1.414
    buf[i:i + n, 1] += sig[:n] * r * 1.414


def kick(dur=0.28, f0=130, f1=45):
    n = int(dur * SR)
    t = np.arange(n) / SR
    f = f1 + (f0 - f1) * np.exp(-t * 28)
    ph = 2 * np.pi * np.cumsum(f) / SR
    body = np.sin(ph) * np.exp(-t * 11)
    click = rng.standard_normal(n) * np.exp(-t * 180) * 0.25
    return body + click


def snare(dur=0.18):
    n = int(dur * SR)
    t = np.arange(n) / SR
    noise = rng.standard_normal(n) * np.exp(-t * 26)
    b, a = signal.butter(2, [1200 / (SR / 2), 6000 / (SR / 2)], btype="band")
    noise = signal.lfilter(b, a, noise)
    tone = np.sin(2 * np.pi * 185 * t) * np.exp(-t * 30) * 0.5
    return noise * 0.9 + tone


def hat(dur=0.05, open_=False):
    n = int(dur * SR)
    t = np.arange(n) / SR
    noise = rng.standard_normal(n)
    b, a = signal.butter(3, 7000 / (SR / 2), btype="high")
    noise = signal.lfilter(b, a, noise)
    return noise * np.exp(-t * (60 if open_ else 140)) * 0.5


def clap(dur=0.2):
    n = int(dur * SR)
    t = np.arange(n) / SR
    noise = rng.standard_normal(n)
    b, a = signal.butter(2, [900 / (SR / 2), 3800 / (SR / 2)], btype="band")
    noise = signal.lfilter(b, a, noise)
    e = np.zeros(n)
    for off in (0.0, 0.012, 0.024):
        i = int(off * SR)
        tt = np.arange(n - i) / SR
        e[i:] += np.exp(-tt * 55)
    return noise * e * 0.6


def bass_note(midi, dur):
    f = note_hz(midi)
    n = int(dur * SR)
    t = np.arange(n) / SR
    sig = (np.sin(2 * np.pi * f * t) + 0.35 * np.sin(2 * np.pi * f * 2 * t)) * env(n, 0.005, 0.1, 0.75, 0.04, dur)
    return sig


def pad_chord(midis, dur, bright=0.9):
    out = 0
    for m in midis:
        out = out + synth_tone(note_hz(m), dur, "saw", a=0.15, d=0.5, s=0.8, r=0.35, detune=7, bright=bright)
    return out / len(midis)


def mix_track(genre):
    if genre == "kpop":
        bpm, bars, key = 118, 8, 60  # C4
    elif genre == "ballad":
        bpm, bars, key = 72, 4, 57  # A3
    else:
        bpm, bars, key = 92, 6, 53  # F3
    beat = 60.0 / bpm
    dur = bars * 4 * beat + 1.2
    n = int(dur * SR)
    drums = np.zeros((n, 2)); bassb = np.zeros((n, 2)); music = np.zeros((n, 2)); lead = np.zeros((n, 2))

    if genre == "kpop":
        chords = [(0, 3, 7), (-3, 0, 4), (-5, -1, 2), (-7, -3, 0)]  # C Am F G
        for b in range(bars * 4):
            t0 = b * beat
            if b % 4 in (0, 2):
                add(drums, t0, kick(), 1.0)
            if b % 4 in (1, 3):
                add(drums, t0, clap(), 0.75, 0.05)
            add(drums, t0, hat(), 0.55 if b % 2 == 0 else 0.35, -0.25)
            add(drums, t0 + beat / 2, hat(open_=(b % 8 == 7)), 0.45, 0.3)
            root = key - 24 + chords[(b // 4) % 4][0]
            add(bassb, t0, bass_note(root + (12 if b % 8 == 7 else 0), beat * 0.9), 0.9)
            if b % 2 == 0:
                add(music, t0, pad_chord([key - 12 + x for x in chords[(b // 4) % 4]], beat * 1.8, 0.9), 0.55, -0.15)
        # lead hook (vocal-like synth)
        hook = [0, 4, 7, 9, 7, 4, 2, 4, 0, 4, 7, 12, 11, 7, 4, 2]
        for i in range(bars * 4):
            if i % 2 == 0 or i % 8 == 3:
                m = key + 12 + hook[i % len(hook)]
                add(lead, i * beat, synth_tone(note_hz(m), beat * 0.85, "square", 0.01, 0.15, 0.65, 0.08, detune=5), 0.5, 0.1)
    elif genre == "ballad":
        prog = [(-4, 0, 3, 7), (-7, -3, 0, 4), (-9, -5, -2, 2), (-5, -1, 2, 7)]
        for bar in range(bars):
            for s in range(8):
                t0 = bar * 4 * beat + s * beat / 2
                ch = prog[bar % len(prog)]
                note = key - 12 + ch[s % len(ch)]
                add(music, t0, synth_tone(note_hz(note), beat * 0.48, "tri", 0.012, 0.3, 0.35, 0.2), 0.45, -0.2 + 0.05 * s)
            add(music, bar * 4 * beat, pad_chord([key - 24 + x for x in prog[bar % len(prog)]], beat * 3.9, 0.75), 0.5, 0.1)
            add(bassb, bar * 4 * beat, bass_note(key - 36 + prog[bar % len(prog)][0], beat * 1.9), 0.7)
            add(bassb, bar * 4 * beat + beat * 2, bass_note(key - 36 + prog[bar % len(prog)][1], beat * 1.8), 0.6)
        mel = [0, 3, 7, 5, 4, 3, 0, 3, 7, 9, 7, 5, 3, 4, 0, 2, 0, 3, 7, 5, 4, 7, 12, 9, 7, 5, 3, 2, 0, 3, 4, 0]
        for i, m in enumerate(mel):
            t0 = i * beat / 2
            add(lead, t0, synth_tone(note_hz(key + 12 + m), beat * 0.9, "sine", 0.05, 0.3, 0.7, 0.2), 0.42, 0.0)
        for b in range(bars):
            add(drums, b * 4 * beat, kick(0.3, 95, 42), 0.55)
            add(drums, b * 4 * beat + 2 * beat, snare(0.2), 0.32, 0.0)
            for s in range(8):
                add(drums, b * 4 * beat + s * beat / 2, hat(0.04), 0.2, 0.25)
    else:  # pophiphop
        prog = [(-2, 2, 5), (0, 3, 7), (-4, 0, 3), (-5, -1, 2)]
        for bar in range(bars):
            for s in range(8):
                t0 = bar * 4 * beat + s * beat / 2
                if s in (0, 2, 4, 6):
                    add(drums, t0, kick(0.3, 110, 42), 0.95)
                if s in (2, 6):
                    add(drums, t0, snare(0.2), 0.7, 0.0)
                add(drums, t0 + beat / 4, hat(0.04), 0.35, -0.2)
                add(drums, t0 + beat / 2, hat(0.04), 0.22, 0.25)
            add(bassb, bar * 4 * beat, bass_note(key - 24 + prog[bar % 4][0], beat * 1.4), 0.95)
            add(bassb, bar * 4 * beat + beat * 2, bass_note(key - 24 + prog[bar % 4][0], beat * 0.9), 0.7)
            for b2 in (0, 2):
                add(music, bar * 4 * beat + b2 * beat, pad_chord([key - 12 + x for x in prog[bar % 4]], beat * 0.9, 0.85), 0.42, 0.15)
        mel = [0, 0, 3, 5, 3, 0, -2, 0, 5, 5, 7, 5, 3, 0, 3, 0, 0, 0, 3, 5, 7, 10, 7, 5, 3, 5, 3, 0, -2, 0, 3, 5]
        for i, m in enumerate(mel):
            if i % 2 == 0 or i % 8 == 5:
                add(lead, i * beat / 2, synth_tone(note_hz(key + 12 + m), beat * 0.55, "square", 0.008, 0.1, 0.5, 0.06, detune=4), 0.38, 0.0)

    # raw mix: 인위적으로 먹먹하게(고역 감쇠) + 저역 부밍 + 음량 낮게
    b, a = signal.butter(1, 5200 / (SR / 2), btype="low")
    dull = np.stack([signal.lfilter(b, a, music[:, 0] + lead[:, 0]), signal.lfilter(b, a, music[:, 1] + lead[:, 1])], axis=1)
    mix = drums * 0.9 + bassb * 0.9 + dull * 0.95 + lead * 0.55
    # 부밍(220Hz 부근 +3dB)
    bb, ab = signal.iirpeak(220 / (SR / 2), 1.2)
    mix = mix + 0.45 * np.stack([signal.lfilter(bb, ab, mix[:, 0]), signal.lfilter(bb, ab, mix[:, 1])], axis=1)
    mix *= 0.5
    return mix


def k_weight(x):
    # BS.1770 K-weighting (스테레오 48k 근사, 44.1k는 계수 근사)
    f0 = 1681.974450955533
    G = 3.999843853973347
    Q = 0.7071752369554196
    K = np.tan(np.pi * f0 / SR)
    Vh = 10 ** (G / 20); Vb = Vh ** 0.4996667741545416
    a0 = 1 + K / Q + K * K
    b1 = np.array([(Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0])
    a1 = np.array([1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0])
    f0 = 38.13547087602444; Q = 0.5003270373238773
    K = np.tan(np.pi * f0 / SR)
    a0 = 1 + K / Q + K * K
    b2 = np.array([1, -2, 1])
    a2 = np.array([1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0])
    y = signal.lfilter(b1, a1, x, axis=0)
    y = signal.lfilter(b2, a2, y, axis=0)
    return y


def lufs(x):
    y = k_weight(x)
    ms = np.mean(y ** 2, axis=0)
    L = -0.691 + 10 * np.log10(ms[0] + ms[1] + 1e-12)
    return L


def true_peak_db(x):
    # 4x oversample
    up = signal.resample_poly(x, 4, 1, axis=0)
    return 20 * np.log10(np.max(np.abs(up)) + 1e-12)


def peaking(x, f0, gain_db, Q=1.0):
    A = 10 ** (gain_db / 40)
    w0 = 2 * np.pi * f0 / SR
    alpha = np.sin(w0) / (2 * Q)
    b = np.array([1 + alpha * A, -2 * np.cos(w0), 1 - alpha * A])
    a = np.array([1 + alpha / A, -2 * np.cos(w0), 1 - alpha / A])
    return signal.lfilter(b / a[0], a / a[0], x, axis=0)


def highpass(x, f, order=2):
    b, a = signal.butter(order, f / (SR / 2), btype="high")
    return signal.lfilter(b, a, x, axis=0)


def compress(x, thr_db=-18, ratio=2.6, attack=0.01, release=0.12, makeup_db=0):
    mono = np.max(np.abs(x), axis=1)
    envlp = np.zeros_like(mono)
    # peak envelope follower
    a_at = np.exp(-1 / (attack * SR)); a_rl = np.exp(-1 / (release * SR))
    e = 0.0
    for i in range(len(mono)):
        v = mono[i]
        e = a_at * e + (1 - a_at) * v if v > e else a_rl * e + (1 - a_rl) * v
        envlp[i] = e
    db = 20 * np.log10(envlp + 1e-9)
    over = np.clip(db - thr_db, 0, None)
    gr = over * (1 - 1 / ratio)
    gain = 10 ** ((makeup_db - gr) / 20)
    return x * gain[:, None]


def limiter(x, ceiling_db=-1.0, lookahead_ms=3.0):
    ceil = 10 ** (ceiling_db / 20)
    peak = np.max(np.abs(x), axis=1)
    if np.max(peak) <= ceil:
        return x
    # lookahead limiter: peak envelope over lookahead window → smooth gain reduction
    la = int(lookahead_ms / 1000 * SR)
    need = np.minimum(1.0, ceil / (peak + 1e-12))
    # min-filter forward looking window
    from scipy.ndimage import minimum_filter1d
    g = minimum_filter1d(need, size=la * 2 + 1, mode="nearest")
    # smooth with moving average (window = la)
    k = np.ones(la) / la
    g = np.convolve(g, k, mode="same")
    g = np.minimum(g, need)
    y = x * g[:, None]
    # final safety hard clip (rare)
    return np.clip(y, -ceil, ceil)


def master(x):
    y = highpass(x, 30, 2)
    y = peaking(y, 300, -2.2, 1.0)
    y = peaking(y, 3200, 1.4, 0.9)
    y = peaking(y, 8500, 1.2, 0.8)
    # air shelf approximation
    y = peaking(y, 11000, 1.6, 0.7)
    y = compress(y, thr_db=-20, ratio=2.4, attack=0.008, release=0.15, makeup_db=0)
    # MP3 인코딩 오버슈트를 감안해 샘플 피크 상한을 -2.3dBFS 로 잡는다 (MP3 true peak ≤ -1.0dBTP)
    for _ in range(8):
        L = lufs(y)
        y = y * 10 ** ((-14.0 - L) / 20)
        tp = true_peak_db(y)
        if tp > -2.3:
            y = limiter(y, -2.3, 3.0)
            L2 = lufs(y)
            y = y * 10 ** ((-14.0 - L2) / 20)
            if true_peak_db(y) > -2.1:
                y = limiter(y, -2.3, 3.0)
        if abs(lufs(y) - (-14.0)) < 0.08 and true_peak_db(y) <= -2.1:
            break
    return y


def write_wav(path, x):
    x = np.clip(x, -1, 1)
    pcm = (x * 32767).astype(np.int16)
    with wave.open(path, "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def ff_measure(path):
    out = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    lufs_i = tp = None
    for line in out.splitlines():
        if "I:" in line and "LUFS" in line and lufs_i is None:
            try: lufs_i = float(line.split("I:")[1].split("LUFS")[0])
            except: pass
        if "Peak:" in line and "dBFS" in line:
            try: tp = float(line.split("Peak:")[1].split("dBFS")[0])
            except: pass
    return lufs_i, tp


def main():
    tmp = tempfile.mkdtemp(prefix="aimm_demos_")
    res = {}
    for genre in ("kpop", "ballad", "pophiphop"):
        raw = mix_track(genre)
        # fade in/out
        fi = int(0.02 * SR); fo = int(0.5 * SR)
        raw[:fi] *= np.linspace(0, 1, fi)[:, None]
        raw[-fo:] *= np.linspace(1, 0, fo)[:, None]
        # before loudness targets (different per genre)
        tgt_before = {"kpop": -18.4, "ballad": -19.1, "pophiphop": -18.7}[genre]
        before = raw * 10 ** ((tgt_before - lufs(raw)) / 20)
        if true_peak_db(before) > -0.5:
            before = limiter(before, -0.5, 2.0)
        after = master(raw * 4.0)
        # trim to equal length (master adds no delay)
        bw = os.path.join(tmp, f"{genre}_before.wav"); aw = os.path.join(tmp, f"{genre}_after.wav")
        write_wav(bw, before); write_wav(aw, after)
        for tag, wav in (("before", bw), ("after", aw)):
            mp3 = os.path.join(OUT, f"{genre}_{tag}.mp3")
            subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", wav, "-codec:a", "libmp3lame", "-b:a", "192k", mp3], check=True)
        bl, bp = ff_measure(os.path.join(OUT, f"{genre}_before.mp3"))
        al, ap = ff_measure(os.path.join(OUT, f"{genre}_after.mp3"))
        res[genre] = {"dur": round(len(raw) / SR, 1), "before": [bl, bp], "after": [al, ap]}
        print(genre, res[genre])
    print("RESULT=" + repr(res))


if __name__ == "__main__":
    main()
