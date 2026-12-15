"""
Builds Slayer's sound-effect pack from scratch: no samples from anyone else, so every
sound is ours to post anywhere (no copyright match, no muted clips).

    python nxo_clip/sfx/make_sfx.py

Writes boom/*.wav (hits for hype moments) and whoosh/*.wav (swooshes for cuts).
Any .wav dropped into those folders gets used too. Each sound is lined up by its
loudest point, so a whoosh peaks right on the cut and a boom lands on the word.
"""
import os
import wave

import numpy as np
from scipy.signal import butter, lfilter, sosfilt

SR = 44100
HERE = os.path.dirname(os.path.abspath(__file__))
rng = np.random.default_rng(7)


def write(path, stereo):
    stereo = stereo / (np.abs(stereo).max() + 1e-9) * 0.89   # peak at -1 dBFS
    pcm = (stereo * 32767).astype('<i2')
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with wave.open(path, 'wb') as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    print(f'{os.path.relpath(path, HERE)}  {len(stereo) / SR:.2f}s')


def room(x, length=0.35, mix=0.12):
    """A short, dark tail so the hit sounds like it's in a space, not a synth."""
    n = int(length * SR)
    ir = rng.standard_normal(n) * np.exp(-np.arange(n) / (0.08 * SR))
    ir = sosfilt(butter(2, 1800, 'low', fs=SR, output='sos'), ir)
    wet = np.convolve(x, ir)[:len(x)]
    return x + mix * wet / (np.abs(wet).max() + 1e-9) * np.abs(x).max()


def boom(fund, start_hz, drop, decay, drive, dur):
    """Pitch-dropping sine, saturated so its harmonics carry on a phone speaker
    (phones can't play the 40-60 Hz fundamental itself), with a soft click on top."""
    t = np.arange(int(dur * SR)) / SR
    f = fund + (start_hz - fund) * np.exp(-t / drop)
    phase = 2 * np.pi * np.cumsum(f) / SR
    # Octave and twelfth on top of the fundamental: that's the part a phone can play.
    body = (np.sin(phase) + 1.1 * np.sin(2 * phase) + 0.9 * np.sin(3 * phase) + 0.5 * np.sin(4 * phase)) * np.exp(-t / decay)
    body = np.tanh(drive * body) / np.tanh(drive)
    body = sosfilt(butter(2, 38, 'high', fs=SR, output='sos'), body)   # rumble nobody hears, just eats headroom
    click = rng.standard_normal(len(t)) * np.exp(-t / 0.004)
    click = sosfilt(butter(2, 2500, 'low', fs=SR, output='sos'), click) * 0.35
    x = room(body + click)
    x *= np.minimum(1, (dur - t) / 0.05)                     # no click at the end
    return np.stack([x, x], 1)


def whoosh(dur, peak, lo, hi, end, q):
    """Noise through a band-pass sweeping lo -> hi -> end, swelling to `peak` seconds
    and panning left to right as it passes."""
    n = int(dur * SR)
    t = np.arange(n) / SR
    noise = rng.standard_normal(n)
    up = np.clip(t / peak, 0, 1)
    down = np.clip((t - peak) / (dur - peak), 0, 1)
    centre = np.where(t < peak, lo * (hi / lo) ** up, hi * (end / hi) ** down)
    out = np.zeros(n)
    zi = np.zeros(2)
    block = 256
    for i in range(0, n, block):                              # time-varying filter, block by block
        fc = centre[i]
        b, a = butter(1, [fc / q ** 0.5, min(fc * q ** 0.5, SR / 2 - 100)], 'band', fs=SR)
        out[i:i + block], zi = lfilter(b, a, noise[i:i + block], zi=zi)
    env = np.where(t < peak, up ** 2.2, np.exp(-down * 5))
    x = out * env
    pan = 0.15 + 0.7 * np.clip(t / dur, 0, 1)                 # left -> right
    return np.stack([x * np.cos(pan * np.pi / 2), x * np.sin(pan * np.pi / 2)], 1)


if __name__ == '__main__':
    write(os.path.join(HERE, 'boom', 'boom_deep.wav'), boom(fund=46, start_hz=170, drop=0.045, decay=0.42, drive=3.5, dur=1.3))
    write(os.path.join(HERE, 'boom', 'boom_punch.wav'), boom(fund=58, start_hz=220, drop=0.03, decay=0.22, drive=5.0, dur=0.8))
    write(os.path.join(HERE, 'whoosh', 'whoosh_fast.wav'), whoosh(dur=0.5, peak=0.3, lo=350, hi=3200, end=900, q=2.2))
    write(os.path.join(HERE, 'whoosh', 'whoosh_air.wav'), whoosh(dur=0.75, peak=0.42, lo=250, hi=2400, end=600, q=1.8))
