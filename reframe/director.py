"""
director.py - the smart 9:16 streamer layout. One webcam big on top, the gameplay under it, and the
top SWITCHES to whoever is doing the thing (yelling, crashing out at the camera, saying the line),
or goes full-screen gameplay for a beat when the game itself is the moment.

  analyze  <cut.mov> <words.json> <out_dir>      -> out_dir/signals.json, out_dir/view.mp4
  zoomview <cut.mov> <out_dir>                    -> out_dir/zoomview.mp4 (what the AI director watches)
  render   <cut.mov> <signals.json> <plan.json> <out.mp4>

analyze measures, per webcam: where the face is (S3FD, 10 fps), how close to the camera it is,
how hard it moves, when it's hidden, and who says each word (Light-ASD: lips vs audio, 25 fps).
view.mp4 is the clip with the cams lettered A, B... and a clock; zoomview.mp4 puts a zoomed-in copy of
each cam on top of it, which is what the AI director watches (blind test 2026-11-25: zoomed cams + these
notes picked the right person 98-99% of the time, the plain view 50-90%).
The AI picks the shots (nxo_clip/modules/director.js); render snaps its cuts to what was measured and draws it.
"""
import sys, os, json, math, subprocess, warnings
from pathlib import Path
import numpy as np
import cv2

warnings.filterwarnings('ignore')
ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / 'vendor_lightasd'
sys.path.insert(0, str(VENDOR))
_cwd = os.getcwd()
os.chdir(str(VENDOR))
import torch                                              # noqa: E402
from model.faceDetector.s3fd import S3FD                   # noqa: E402
from ASD import ASD                                        # noqa: E402
import python_speech_features                              # noqa: E402
os.chdir(_cwd)

DET_FPS = 10
DET_SCALE = 0.5          # full frame at half size still finds a 28 px face across the room
DET_CONF = 0.8
ASD_FPS = 25
OUT_W, OUT_H = 1080, 1920
MAX_ZOOM = 5.4           # never blow a cam up more than this: past it the face turns to mush
LETTERS = 'ABCD'


def even(v):
    return int(round(v)) // 2 * 2


def probe(path):
    out = subprocess.check_output(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
                                   'stream=width,height,r_frame_rate:format=duration', '-of', 'json', path])
    j = json.loads(out)
    s = j['streams'][0]
    num, den = s['r_frame_rate'].split('/')
    return int(s['width']), int(s['height']), float(num) / float(den), float(j['format']['duration'])


def frames(path, fps, w, h, gray=False):
    """Decoded frames at a fixed rate, one at a time (a 1080p clip never sits in memory whole)."""
    ch = 1 if gray else 3
    p = subprocess.Popen(['ffmpeg', '-v', 'error', '-i', path, '-vf', f'fps={fps}', '-f', 'rawvideo',
                          '-pix_fmt', 'gray' if gray else 'rgb24', '-'], stdout=subprocess.PIPE)
    size = w * h * ch
    while True:
        buf = p.stdout.read(size)
        if len(buf) < size:
            break
        yield np.frombuffer(buf, np.uint8).reshape(h, w) if gray else np.frombuffer(buf, np.uint8).reshape(h, w, 3)
    p.wait()


# ── 1. faces -> webcams ──────────────────────────────────────────────────────────────────────────

def detect_all(path, w, h):
    dev = 'mps' if torch.backends.mps.is_available() else 'cpu'
    os.chdir(str(VENDOR))
    det = S3FD(device=dev)
    os.chdir(_cwd)
    out = []
    for img in frames(path, DET_FPS, w, h):
        boxes = det.detect_faces(img, conf_th=DET_CONF, scales=[DET_SCALE])
        out.append([(float((b[0] + b[2]) / 2), float((b[1] + b[3]) / 2), float(b[2] - b[0]), float(b[3] - b[1])) for b in boxes])
    return out


def find_cams(dets, w, h):
    """A webcam = a face that's there most of the clip and stays in its corner of the screen (it can
    come closer or step back, but it doesn't drive across the map like a game character)."""
    clusters = []
    for fi, faces in enumerate(dets):
        for f in faces:
            cx, cy, fw, fh = f
            best = None
            for c in clusters:
                mx, my = np.median(c['x'][-40:]), np.median(c['y'][-40:])
                mw, mh = np.median(c['w'][-40:]), np.median(c['h'][-40:])
                if abs(cx - mx) < 2.2 * max(mw, fw) and abs(cy - my) < 2.5 * max(mh, fh):
                    best = c
                    break
            if best is None:
                best = {'x': [], 'y': [], 'w': [], 'h': [], 'frames': set()}
                clusters.append(best)
            best['x'].append(cx); best['y'].append(cy); best['w'].append(fw); best['h'].append(fh)
            best['frames'].add(fi)
    cams = []
    for c in clusters:
        cover = len(c['frames']) / max(1, len(dets))
        spread = (np.percentile(c['x'], 90) - np.percentile(c['x'], 10)) / w
        if cover >= 0.4 and spread < 0.15 and np.median(c['h']) < 0.35 * h:
            cams.append({'x': float(np.median(c['x'])), 'y': float(np.median(c['y'])),
                         'w': float(np.median(c['w'])), 'h': float(np.median(c['h'])), 'cover': round(cover, 2)})
    cams.sort(key=lambda c: c['x'])           # A = leftmost
    return cams


def tracks_for(cams, dets):
    """Each cam's face per detection frame (or None), following it as it moves."""
    tracks = []
    for cam in cams:
        last = (cam['x'], cam['y'], cam['w'], cam['h'])
        tr = []
        for faces in dets:
            pick, best = None, 1e9
            for f in faces:
                d = math.hypot(f[0] - last[0], f[1] - last[1])
                ratio = f[3] / last[3]
                home = math.hypot(f[0] - cam['x'], f[1] - cam['y'])
                if d < 2.5 * max(last[3], f[3]) and 0.4 < ratio < 2.5 and home < 4 * max(cam['h'], f[3]) and d < best:
                    pick, best = f, d
            tr.append(pick)
            if pick:
                last = pick
        tracks.append(tr)
    return tracks


def to_rate(track, n_out, fps_in=DET_FPS, fps_out=ASD_FPS, max_gap=0.4):
    """Detection-rate track -> per-frame boxes at fps_out (gaps up to max_gap s are filled)."""
    ts = np.array([i / fps_in for i, f in enumerate(track) if f])
    if len(ts) == 0:
        return [None] * n_out
    vals = np.array([f for f in track if f])
    out = []
    for k in range(n_out):
        t = k / fps_out
        j = np.searchsorted(ts, t)
        if j < len(ts) and abs(ts[j] - t) < 1e-6:
            out.append(tuple(vals[j]))
            continue
        lo, hi = j - 1, j
        if lo >= 0 and hi < len(ts) and ts[hi] - ts[lo] <= max_gap + 1e-6:
            a = (t - ts[lo]) / (ts[hi] - ts[lo])
            out.append(tuple(vals[lo] * (1 - a) + vals[hi] * a))
        elif lo >= 0 and t - ts[lo] <= 0.5 / fps_in:
            out.append(tuple(vals[lo]))
        elif hi < len(ts) and ts[hi] - t <= 0.5 / fps_in:
            out.append(tuple(vals[hi]))
        else:
            out.append(None)
    return out


# ── 2. who's talking (Light-ASD) ─────────────────────────────────────────────────────────────────

def asd_scores(cut, w, h, dur, tracks25):
    """Per cam, per 25 fps frame: Light-ASD talking score (lips in sync with the audio), NaN when the
    face isn't there. >0 = that mouth is the voice."""
    os.chdir(str(VENDOR))
    asd = ASD(device='cpu')
    asd.loadParameters(str(VENDOR / 'weight' / 'finetuning_TalkSet.model'))
    asd.eval()
    os.chdir(_cwd)
    wav = subprocess.run(['ffmpeg', '-v', 'error', '-i', cut, '-ac', '1', '-ar', '16000', '-f', 's16le', '-'],
                         stdout=subprocess.PIPE, check=True).stdout
    audio = np.frombuffer(wav, np.int16)
    n = len(tracks25[0])
    # smoothed crop boxes (the TalkNet way: median-filtered centre and size)
    from scipy import signal
    crops = []
    for tr in tracks25:
        idx = [k for k, f in enumerate(tr) if f]
        boxes = [None] * n
        if idx:
            arr = np.array([tr[k] for k in idx])
            k_ = 13 if len(idx) >= 13 else (len(idx) // 2) * 2 + 1
            xs, ys = signal.medfilt(arr[:, 0], k_), signal.medfilt(arr[:, 1], k_)
            ss = signal.medfilt(np.maximum(arr[:, 2], arr[:, 3]) / 2, k_)
            for j, k in enumerate(idx):
                boxes[k] = (xs[j], ys[j], ss[j])
        crops.append(boxes)
    faces = [[None] * n for _ in tracks25]
    cs = 0.40
    for k, img in enumerate(frames(cut, ASD_FPS, w, h, gray=True)):
        if k >= n:
            break
        for c, boxes in enumerate(crops):
            b = boxes[k]
            if not b:
                continue
            mx, my, bs = b
            bsi = int(bs * (1 + 2 * cs))
            pad = np.pad(img, ((bsi, bsi), (bsi, bsi)), 'constant', constant_values=110)
            my_, mx_ = my + bsi, mx + bsi
            face = pad[int(my_ - bs):int(my_ + bs * (1 + 2 * cs)), int(mx_ - bs * (1 + cs)):int(mx_ + bs * (1 + cs))]
            if face.size == 0:
                continue
            faces[c][k] = cv2.resize(face, (224, 224))[56:168, 56:168]
    out = []
    for c in range(len(tracks25)):
        sc = np.full(n, np.nan)
        k = 0
        while k < n:
            if faces[c][k] is None:
                k += 1
                continue
            j = k
            while j < n and faces[c][j] is not None:
                j += 1
            if j - k >= 13:                                  # at least half a second of face
                v = np.array(faces[c][k:j])
                a = audio[int(k / ASD_FPS * 16000):int(j / ASD_FPS * 16000)]
                mf = python_speech_features.mfcc(a, 16000, numcep=13, winlen=0.025, winstep=0.010)
                length = min((mf.shape[0] - mf.shape[0] % 4) / 100, v.shape[0] / ASD_FPS)
                mf, v = mf[:int(round(length * 100))], v[:int(round(length * ASD_FPS))]
                passes = []
                for d in (1, 1, 2, 3):
                    s = []
                    with torch.no_grad():
                        for i in range(int(math.ceil(length / d))):
                            ai = torch.FloatTensor(mf[i * d * 100:(i + 1) * d * 100]).unsqueeze(0)
                            vi = torch.FloatTensor(v[i * d * ASD_FPS:(i + 1) * d * ASD_FPS]).unsqueeze(0)
                            if ai.shape[1] == 0 or vi.shape[1] == 0:
                                continue
                            o = asd.model.forward_audio_visual_backend(asd.model.forward_audio_frontend(ai), asd.model.forward_visual_frontend(vi))
                            s.extend(asd.lossAV.forward(o, labels=None))
                    passes.append(s)
                m = min(len(p) for p in passes)
                if m:
                    sc[k:k + m] = np.mean([p[:m] for p in passes], axis=0)
            k = j
        out.append(sc)
    return out


# ── 3. what the AI gets told ─────────────────────────────────────────────────────────────────────

def spans(mask, fps, min_len):
    out, k = [], 0
    while k < len(mask):
        if mask[k]:
            j = k
            while j < len(mask) and mask[j]:
                j += 1
            if (j - k) / fps >= min_len:
                out.append((round(k / fps, 1), round(j / fps, 1)))
            k = j
        else:
            k += 1
    return out


def who_said(words, scores):
    """Each word -> the cam whose lips match it (Light-ASD), or '?' when nobody clearly does.
    Scores are taken against each face's own usual: a big sharp face that laughs all clip reads
    'talking' all clip, a small face across the room never scores high, so raw scores would hand
    every line to the big face."""
    usual = [float(np.nanmedian(sc)) if np.any(~np.isnan(sc)) else 0.0 for sc in scores]
    lines = []
    for wd in words:
        a, b = int(wd['start'] * ASD_FPS), max(int(wd['start'] * ASD_FPS) + 1, int(math.ceil(wd['end'] * ASD_FPS)))
        best, best_v, second = '?', -1e9, -1e9
        for c, sc in enumerate(scores):
            seg = sc[max(0, a - 2):b + 2]
            seg = seg[~np.isnan(seg)]
            if len(seg) == 0:
                continue
            v = float(np.mean(seg)) - usual[c]
            if v > best_v:
                second, best_v, best = best_v, v, LETTERS[c]
            elif v > second:
                second = v
        who = best if best_v > -0.3 and best_v - second > 0.5 else '?'
        text = wd.get('punctuated_word') or wd.get('word') or ''
        if lines and lines[-1]['who'] == who and wd['start'] - lines[-1]['to'] < 0.8:
            lines[-1]['text'] += ' ' + text
            lines[-1]['to'] = round(wd['end'], 1)
        else:
            lines.append({'from': round(wd['start'], 1), 'to': round(wd['end'], 1), 'who': who, 'text': text})
    return lines


def analyze(cut, words_file, out_dir):
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    w, h, fps, dur = probe(cut)
    dets = detect_all(cut, w, h)
    cams = find_cams(dets, w, h)
    if not cams:
        json.dump({'error': 'no webcam found'}, open(out_dir / 'signals.json', 'w'))
        return
    tracks = tracks_for(cams, dets)
    n25 = int(dur * ASD_FPS)
    tracks25 = [to_rate(t, n25) for t in tracks]
    scores = asd_scores(cut, w, h, dur, tracks25)
    words = json.load(open(words_file)) if words_file and words_file != '-' and os.path.exists(words_file) else []
    lines = who_said(words, scores) if words else []

    events, per_cam = [], []
    for c, cam in enumerate(cams):
        L = LETTERS[c]
        tr = tracks[c]
        hs = np.array([f[3] if f else np.nan for f in tr])
        usual = float(np.nanmedian(hs))
        # how close to the camera: face height against this cam's usual
        close = np.nan_to_num(hs / usual, nan=0)
        sm = np.convolve(close, np.ones(5) / 5, mode='same')
        for a, b in spans(sm >= 1.45, DET_FPS, 0.6):
            seg = close[int(a * DET_FPS):int(b * DET_FPS)]
            events.append({'from': a, 'to': b, 'cam': L, 'what': f'right up close to the camera (face {np.max(seg):.1f}x its usual size)'})
        for a, b in spans(np.isnan(hs), DET_FPS, 0.6):
            events.append({'from': a, 'to': b, 'cam': L, 'what': 'face not visible (turned away, head down or out of frame)'})
        # how hard the face moves: centre travel per second in face heights
        mv = np.zeros(len(tr))
        for k in range(1, len(tr)):
            if tr[k] and tr[k - 1]:
                mv[k] = math.hypot(tr[k][0] - tr[k - 1][0], tr[k][1] - tr[k - 1][1]) / max(tr[k][3], 1) * DET_FPS
        msm = np.convolve(mv, np.ones(5) / 5, mode='same')
        for a, b in spans(msm >= 1.2, DET_FPS, 0.5):
            events.append({'from': a, 'to': b, 'cam': L, 'what': 'moving a lot'})
        talk = scores[c]
        per_cam.append({'letter': L, **cam, 'usual_face_h': round(usual, 1),
                        'track': [[round(v, 1) for v in f] if f else None for f in tr],
                        'talk': [None if np.isnan(v) else round(float(v), 2) for v in talk]})
    events.sort(key=lambda e: (e['from'], e['cam']))
    sig = {'video': {'w': w, 'h': h, 'fps': fps, 'duration': round(dur, 3)}, 'cams': per_cam,
           'lines': lines, 'events': events}
    json.dump(sig, open(out_dir / 'signals.json', 'w'))

    # the AI's copy: small, cams lettered, a clock on top
    draw = []
    font = '/System/Library/Fonts/Supplemental/Arial Bold.ttf'
    for c, cam in enumerate(cams):
        x = cam['x'] + cam['w'] * 1.3 if cam['x'] < w / 2 else cam['x'] - cam['w'] * 1.3 - 60
        y = cam['y'] - cam['h'] * 1.5
        draw.append(f"drawtext=fontfile='{font}':text='{LETTERS[c]}':x={int(x)}:y={int(max(0, y))}:fontsize=90:fontcolor=yellow:borderw=6:bordercolor=black")
    draw.append(f"drawtext=fontfile='{font}':text='%{{pts\\:hms}}':x=(w-tw)/2:y=20:fontsize=64:fontcolor=yellow:box=1:boxcolor=black@0.7:boxborderw=10")
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', cut, '-vf', ','.join(draw) + ',scale=960:540', '-r', '30',
                    '-c:v', 'libx264', '-preset', 'fast', '-crf', '26', '-c:a', 'aac', '-b:a', '128k', str(out_dir / 'view.mp4')], check=True)
    print(json.dumps({'cams': [{k: v for k, v in c.items() if k not in ('track', 'talk')} for c in per_cam],
                      'lines': lines, 'events': events}, indent=1))


def relines(sig_file, words_file):
    """Redo who-said-what from the saved talk scores (no face pass)."""
    sig = json.load(open(sig_file))
    scores = [np.array([np.nan if v is None else v for v in c['talk']]) for c in sig['cams']]
    sig['lines'] = who_said(json.load(open(words_file)), scores)
    json.dump(sig, open(sig_file, 'w'))
    for l in sig['lines']:
        print(f"{l['from']:5.1f}-{l['to']:5.1f} {l['who']}: {l['text']}")


def zoomview(cut, out_dir):
    """The AI's copy with a zoomed-in row on top: each cam framed on its head (the whole clip), then the
    lettered view under it."""
    from director_render import frame_cam
    out_dir = Path(out_dir)
    sig = json.load(open(out_dir / 'signals.json'))
    W, H, d = sig['video']['w'], sig['video']['h'], sig['video']['duration']
    n = len(sig['cams'])
    tw = even(960 / n)
    crops = [frame_cam(c['track'], 0, d, int(1080 * 540 / tw), W, H) for c in sig['cams']]
    g = f"[0:v]split={n}" + ''.join(f'[c{i}]' for i in range(n)) + ';'
    g += ';'.join(f"[c{i}]crop={c[0]}:{c[1]}:{c[2]}:{c[3]},scale={tw}:540,setsar=1[z{i}]" for i, c in enumerate(crops)) + ';'
    top = ''.join(f'[z{i}]' for i in range(n))
    g += (f"{top}hstack=inputs={n}[top0];" if n > 1 else f"{top}null[top0];") + f"[top0]scale=960:540,setsar=1[top];"
    g += "[1:v]scale=960:540,setsar=1[ff];[top][ff]vstack[v]"
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', cut, '-i', str(out_dir / 'view.mp4'), '-filter_complex', g,
                    '-map', '[v]', '-map', '1:a', '-r', '30', '-c:v', 'libx264', '-preset', 'fast', '-crf', '26',
                    '-c:a', 'aac', '-b:a', '128k', str(out_dir / 'zoomview.mp4')], check=True)


if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    if sys.argv[1] == 'zoomview':
        zoomview(*sys.argv[2:4])
    elif sys.argv[1] == 'analyze':
        analyze(*sys.argv[2:5])
    elif sys.argv[1] == 'relines':
        relines(*sys.argv[2:4])
    elif sys.argv[1] == 'render':
        from director_render import render
        render(*sys.argv[2:6])
