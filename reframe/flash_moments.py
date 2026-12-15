"""
flash_moments.py <video> <words.json>  ->  JSON list of moments a flash could land on, each to the frame:
  cut     the picture's shapes change all at once (edge maps, so a colour change doesn't count)
  impact  a sudden burst of movement that isn't a cut (a crash, a spin, a hit)
  shout   a word that starts loud and sudden (a scream, "YO!")
nxo_clip/modules/flash.js shows these to Gemini, which picks the few that deserve a flash. Gemini's own
timestamps are guesses (off by 0.3-0.5 s), so it only ever picks from this list.
"""
import sys, json, subprocess
import numpy as np

src, words_file = sys.argv[1], sys.argv[2]
W, H = 180, 320
fps = eval(subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=r_frame_rate',
                           '-of', 'csv=p=0', src], capture_output=True, text=True).stdout.strip().split('\n')[0])
raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', src, '-vf', f'scale={W}:{H},format=gray', '-f', 'rawvideo', '-'],
                     capture_output=True, check=True).stdout
fr = np.frombuffer(raw, np.uint8).reshape(-1, H, W).astype(np.float32)


def edges(x):
    x = (x - x.mean()) / (x.std() + 1e-6)
    e = np.abs(np.diff(x, axis=1))[:-1] + np.abs(np.diff(x, axis=0))[:, :-1]
    return (e - e.mean()) / (e.std() + 1e-6)


moments = []
prev, change = None, np.zeros(len(fr))
for i, f in enumerate(fr):
    e = edges(f)
    if prev is not None:
        change[i] = np.mean(np.abs(f - fr[i - 1]))
        if float((e * prev).mean()) < 0.35 and (not moments or i / fps - moments[-1]['t'] > 0.3):
            moments.append({'t': round(i / fps, 4), 'kind': 'cut'})
    prev = e
cuts = [m['t'] for m in moments]

# impacts: the biggest bursts of movement (in-game crashes, spins), well away from any cut
moving = change[change > 0]
if len(moving):
    bar = max(4 * np.median(moving), 12)
    peaks = [i for i in range(2, len(change) - 2) if change[i] > bar and change[i] == change[i - 2:i + 3].max()]
    for i in sorted(peaks, key=lambda i: -change[i]):
        t = i / fps
        if all(abs(t - c) > 0.25 for c in cuts) and all(abs(t - m['t']) > 0.6 for m in moments if m['kind'] == 'impact'):
            moments.append({'t': round(t, 4), 'kind': 'impact'})
        if sum(m['kind'] == 'impact' for m in moments) >= 6:
            break

# shouts: words that start much louder than the half second before them
sr = 16000
a = np.frombuffer(subprocess.run(['ffmpeg', '-v', 'error', '-i', src, '-ac', '1', '-ar', str(sr), '-f', 'f32le', '-'],
                                 capture_output=True, check=True).stdout, np.float32)
db = lambda x: 20 * np.log10(np.sqrt(np.mean(x * x)) + 1e-6) if len(x) else -120
words = [w for w in json.load(open(words_file)) if not w.get('tag')]
shouts = []
for w in words:
    s = int(w['start'] * sr)
    now, before = db(a[s:s + int(0.25 * sr)]), db(a[max(0, s - int(0.5 * sr)):s])
    if now > -22 and now - before > 6:
        shouts.append((now, w))
for now, w in sorted(shouts, key=lambda x: -x[0])[:6]:
    moments.append({'t': round(w['start'], 4), 'kind': 'shout', 'word': w.get('punctuated_word') or w.get('word')})

moments.sort(key=lambda m: m['t'])
print(json.dumps({'fps': fps, 'duration': round(len(fr) / fps, 3), 'moments': moments}))
