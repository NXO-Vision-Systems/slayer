"""
director_render.py - draws the director's plan as a 9:16 video.

plan.json: {"shots": [{"from", "to", "show": "A" | "B" | ... | "game", "game": view, "why"}]}
  A, B...  that webcam on top (framed on the whole head, cap to chin), the gameplay under it
  game     the gameplay alone, full screen
  view     which part of the game screen shows (default center):
             center  the middle, zoomed in (the car, the character)
             left    the left part, as big    right  the right part, as big
             full    the WHOLE game screen, nothing cut off, over a blurred copy of itself (a wide
                     scene; text comes out small)
             focus   punch in 1.4x more on one spot, focus_x/focus_y (0-100 across/down the game
                     screen): the text or menu option the moment is about, big enough to read
                     (2026-11-26: a center crop cut "The End of the Road (61%)" off a save screen,
                     the one thing the clip was about, and the whole screen made it too small)

The AI's cut times are rough (it sees ~1 frame a second), so each cut is snapped to what was
measured: the first word of whoever the next shot shows, the moment they lunge at the camera,
the moment their face comes back. Shots under MIN_SHOT get folded into a neighbour.
The top panel is the same height all clip, so the gameplay under it never jumps.
"""
import json, math, subprocess
import numpy as np

OUT_W, OUT_H = 1080, 1920
MAX_ZOOM = 5.4        # never blow a cam up more than this
MIN_SHOT = 0.8
LEAD = 0.12           # cut this far before the word / move that starts the next shot
# A cut a beat early is fine (you see them wind up); a cut late misses the start of the line. So a
# cut moves earlier freely, later only a hair.
SNAP_BEFORE, SNAP_AFTER = 0.9, 0.25
DET_FPS = 10


def even(v):
    return int(round(v)) // 2 * 2


VIEWS = ('follow', 'center', 'left', 'right', 'full', 'focus')
FOCUS_ZOOM = 1.4


def clean(shots, dur, letters):
    ok = set(letters) | {l + '_full' for l in letters} | {'game'}
    s = sorted([dict(x) for x in shots if x.get('show') in ok], key=lambda x: x['from'])
    for x in s:
        # a full-face shot keeps its game view too: on a small webcam it falls back to face + game
        x['game'] = x.get('game') if x.get('game') in VIEWS else 'follow'
        if x['game'] == 'focus' and not all(isinstance(x.get(k), (int, float)) for k in ('focus_x', 'focus_y')):
            x['game'] = 'center'
    if not s:
        return [{'from': 0.0, 'to': dur, 'show': letters[0], 'why': 'fallback'}]
    s[0]['from'] = 0.0
    for a, b in zip(s, s[1:]):
        a['to'] = b['from'] = max(a['from'], min(b['from'], dur))
    s[-1]['to'] = dur
    s = [x for x in s if x['to'] - x['from'] > 1e-3]
    return merge(s)


def merge(s):
    out = []
    for x in s:
        if out and out[-1]['show'] == x['show'] and all(out[-1].get(k) == x.get(k) for k in ('game', 'focus_x', 'focus_y')):
            out[-1]['to'] = x['to']
            out[-1]['why'] += ' / ' + x.get('why', '')
        else:
            out.append(dict(x))
    return out


def absorb_short(s):
    """A shot shorter than MIN_SHOT joins the longer of its neighbours."""
    while len(s) > 1:
        i = min(range(len(s)), key=lambda k: s[k]['to'] - s[k]['from'])
        if s[i]['to'] - s[i]['from'] >= MIN_SHOT:
            break
        if i == 0:
            s[1]['from'] = s[0]['from']
        elif i == len(s) - 1:
            s[-2]['to'] = s[-1]['to']
        else:
            left, right = s[i - 1], s[i + 1]
            if left['to'] - left['from'] >= right['to'] - right['from']:
                left['to'] = s[i]['to']
            else:
                right['from'] = s[i]['from']
        del s[i]
        s = merge(s)
    return s


def snap(s, sig):
    """Move each cut to the nearest measured start of what the next shot shows."""
    lines, events = sig['lines'], sig['events']
    moves = []
    for i in range(1, len(s)):
        t, nxt, prev = s[i]['from'], s[i]['show'].split('_')[0], s[i - 1]['show'].split('_')[0]
        cands = []
        if nxt == prev:          # same person, new look (face + game -> full face): the AI's beat stands
            continue
        if nxt != 'game':
            # their line, or a line nobody could pin (the AI may know whose it is): cut just before it
            cands += [l['from'] - LEAD for l in lines if l['who'] in (nxt, '?')]
            cands += [e['from'] - LEAD for e in events if e['cam'] == nxt and 'not visible' not in e['what']]
            cands += [e['to'] for e in events if e['cam'] == nxt and 'not visible' in e['what']]
        if prev != 'game':
            cands += [e['from'] for e in events if e['cam'] == prev and 'not visible' in e['what']]
        cands = [c for c in cands if t - SNAP_BEFORE <= c <= t + SNAP_AFTER and s[i - 1]['from'] + 0.3 < c < s[i]['to'] - 0.3]
        if cands:
            c = min(cands, key=lambda c: abs(c - t))
            moves.append((round(t, 2), round(c, 2)))
            s[i - 1]['to'] = s[i]['from'] = c
    return s, moves


def head_union(track, a, b):
    """The head (cap to chin) over [a, b]: robust union of where it goes."""
    boxes = [f for k, f in enumerate(track) if f and a <= k / DET_FPS < b]
    if not boxes:
        boxes = [f for f in track if f]
    arr = np.array(boxes)
    cx, cy, fw, fh = arr[:, 0], arr[:, 1], arr[:, 2], arr[:, 3]
    top = np.percentile(cy - 0.85 * fh, 8)
    bottom = np.percentile(cy + 0.75 * fh, 92)
    left = np.percentile(cx - 0.75 * fw, 8)
    right = np.percentile(cx + 0.75 * fw, 92)
    return top, bottom, left, right


def frame_cam(track, a, b, panel_h, W, H):
    aspect = OUT_W / panel_h
    top, bottom, left, right = head_union(track, a, b)
    need_h, need_w = (bottom - top) * 1.15, (right - left) * 1.15
    cw = max(need_w, need_h * aspect, OUT_W / MAX_ZOOM)
    ch = cw / aspect
    if ch > H:
        ch, cw = H, H * aspect
    if cw > W:
        cw, ch = W, W / aspect
    mid_x = (left + right) / 2
    head_mid = (top + bottom) / 2
    # far away (the crop is way taller than the head): head in the upper part, body under it
    cy = head_mid - 0.40 * ch if ch > 1.6 * (bottom - top) else head_mid - ch / 2
    cx = mid_x - cw / 2
    cx = max(0, min(W - cw, cx))
    cy = max(0, min(H - ch, cy))
    return [even(cw), even(ch), even(cx), even(cy)]


def follow_path(cut, a, b, W, H, rw, cams):
    """Where the action is across the game, over [a, b): per 0.1 s, the middle of what MOVES
    (frame differences, the webcams masked out), smoothed like a camera operator (slow, no jitter),
    as crop-x keyframes [(t from the shot start, x)]."""
    import subprocess
    sw, sh = 320, int(320 * H / W) // 2 * 2
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', f'{a:.3f}', '-t', f'{max(0.2, b - a):.3f}', '-i', cut,
                          '-vf', f'fps=10,scale={sw}:{sh},format=gray', '-f', 'rawvideo', '-'], capture_output=True).stdout
    fr = np.frombuffer(raw, np.uint8)
    n = len(fr) // (sw * sh)
    if n < 2:
        return [(0.0, (W - rw) / 2)]
    fr = fr[:n * sw * sh].reshape(n, sh, sw).astype(np.float32)
    mask = np.ones((sh, sw), np.float32)
    for c in cams:                                   # a webcam moves too: it's not the game's action
        k = sw / W
        x0, x1 = (c['x'] - 2.2 * c['w']) * k, (c['x'] + 2.2 * c['w']) * k
        y0, y1 = (c['y'] - 2.2 * c['h']) * k, (c['y'] + 2.8 * c['h']) * k
        mask[max(0, int(y0)):int(y1), max(0, int(x0)):int(x1)] = 0
    xs = np.arange(sw, dtype=np.float32)
    raw_x, cur = [], W / 2
    for t in range(1, n):
        d = np.abs(fr[t] - fr[t - 1]) * mask
        d[d < 12] = 0
        col = d.sum(0)
        if col.sum() > 0.002 * 255 * sw * sh:          # enough movement to follow
            cur = float((col * xs).sum() / col.sum()) / sw * W
        raw_x.append(cur)
    # a camera operator: ease toward the action, at most a third of the screen per second
    out, x = [], raw_x[0]
    for t, target in enumerate(raw_x):
        x += max(-W / 30, min(W / 30, (target - x) * 0.25))
        out.append(x)
    keys = []
    for t in range(0, len(out), 3):                  # a keyframe every 0.3 s
        cx = float(np.mean(out[t:t + 3]))
        keys.append((round((t + 1) / 10, 2), max(0.0, min(W - rw, cx - rw / 2))))
    return keys or [(0.0, (W - rw) / 2)]


def path_expr(keys):
    """Keyframes -> an ffmpeg expression of t (linear in between)."""
    if len(keys) == 1:
        return f'{keys[0][1]:.0f}'
    e = f'{keys[-1][1]:.0f}'
    for (t0, x0), (t1, x1) in reversed(list(zip(keys, keys[1:]))):
        e = f"if(lt(t\\,{t1:.2f})\\,{x0:.0f}+({x1:.0f}-{x0:.0f})*(t-{t0:.2f})/{max(0.01, t1 - t0):.2f}\\,{e})"
    return f"if(lt(t\\,{keys[0][0]:.2f})\\,{keys[0][1]:.0f}\\,{e})"


def game_view(inp, out, view, out_w, out_h, W, H, i, fx=50, fy=50, path=None):
    """The gameplay part of the frame, out_w x out_h: a full-height slice (center/left/right), the
    whole screen fitted over a blurred copy (full), or a punch-in on one spot (focus)."""
    if view == 'focus':
        ch = H / FOCUS_ZOOM
        cw = ch * out_w / out_h
        if cw > W:
            cw, ch = W, W * out_h / out_w
        x = max(0, min(W - cw, fx / 100 * W - cw / 2))
        y = max(0, min(H - ch, fy / 100 * H - ch / 2))
        return f"[{inp}]crop={even(cw)}:{even(ch)}:{even(x)}:{even(y)},scale={out_w}:{out_h}:flags=lanczos,setsar=1[{out}]"
    if view == 'full':
        fw, fh = out_w, even(out_w * H / W)
        if fh > out_h:
            fw, fh = even(out_h * W / H), out_h
        return (f"[{inp}]split=2[ga{i}][gb{i}];"
                f"[ga{i}]scale={out_w}:{out_h}:force_original_aspect_ratio=increase,crop={out_w}:{out_h},boxblur=24:2,eq=brightness=-0.12,setsar=1[gbg{i}];"
                f"[gb{i}]scale={fw}:{fh}:flags=lanczos,setsar=1[gfg{i}];"
                f"[gbg{i}][gfg{i}]overlay=(W-w)/2:(H-h)/2[{out}]")
    rw = min(W, H * out_w / out_h)
    if view == 'follow' and path:
        return f"[{inp}]crop={even(rw)}:{H}:'{path_expr(path)}':0,scale={out_w}:{out_h}:flags=lanczos,setsar=1[{out}]"
    x = {'left': 0, 'right': W - rw}.get(view, (W - rw) / 2 + 20)
    x = max(0, min(W - rw, x))
    return f"[{inp}]crop={even(rw)}:{H}:{even(x)}:0,scale={out_w}:{out_h}:flags=lanczos,setsar=1[{out}]"


FULL_MAX_FACES = 3.2   # a full-face crop taller than this many face heights runs past a small webcam
                       # (into the chat or the game under it): that cam gets face + game instead


def full_ok(cam, crop):
    return crop[1] <= FULL_MAX_FACES * cam['usual_face_h']


def render(cut, sig_file, plan_file, out):
    sig = json.load(open(sig_file))
    plan = json.load(open(plan_file))
    W, H, fps, dur = sig['video']['w'], sig['video']['h'], sig['video']['fps'], sig['video']['duration']
    cams = {c['letter']: c for c in sig['cams']}
    letters = [c['letter'] for c in sig['cams']]

    shots = clean(plan['shots'], dur, letters)
    shots, moves = snap(shots, sig)
    shots = absorb_short(merge(shots))
    for x in shots:                                   # cut on frame boundaries
        x['from'], x['to'] = round(x['from'] * fps) / fps, round(x['to'] * fps) / fps
    shots[-1]['to'] = dur

    # the top panel's height: from the biggest (sharpest) cam's head, same all clip
    main = max(sig['cams'], key=lambda c: c['usual_face_h'])
    fw = np.nanmedian([f[2] for f in main['track'] if f])
    fh = np.nanmedian([f[3] for f in main['track'] if f])
    panel_h = even(max(760, min(1000, OUT_W * 1.84 * fh / (3.0 * fw))))
    game_h = OUT_H - panel_h

    # A full-face shot on a cam too small for it falls back to face + game: it keeps the game view of
    # the shot before it (or after), so the game doesn't jump to a crop that cuts the moment off.
    for k, x in enumerate(shots):
        if x['show'].endswith('_full') and not full_ok(cams[x['show'][0]], frame_cam(cams[x['show'][0]]['track'], x['from'], x['to'], OUT_H, W, H)):
            near = [y for y in (shots[k - 1] if k else None, shots[k + 1] if k + 1 < len(shots) else None) if y and not y['show'].endswith('_full')]
            if near:
                x.update({key: near[0].get(key) for key in ('game', 'focus_x', 'focus_y')})

    # The whole 16:9 screen under a face comes out tiny (1080 wide, ~600 tall): a split shot never
    # gets 'full', it takes its neighbour's view (or the middle).
    for k, x in enumerate(shots):
        if x['show'] != 'game' and x['game'] == 'full':
            near = [y for y in (shots[k - 1] if k else None, shots[k + 1] if k + 1 < len(shots) else None)
                    if y and y['show'] != 'game' and y['game'] != 'full']
            x.update({key: near[0].get(key) for key in ('game', 'focus_x', 'focus_y')} if near else {'game': 'center'})

    parts, labels, report = [], [], []
    n = len(shots)
    graph = f'[0:v]split={n}' + ''.join(f'[s{i}]' for i in range(n)) + ';'
    for i, x in enumerate(shots):
        # by frame number, not seconds: a float time can land a cut's frame in both shots (a frozen
        # frame at every cut, and the sound slides a frame per cut)
        a, b = round(x['from'] * fps), round(x['to'] * fps)
        trim = f"[s{i}]trim=start_frame={a}" + (f":end_frame={b}" if i < n - 1 else '') + ",setpts=PTS-STARTPTS"
        if x['show'] == 'game':
            path = follow_path(cut, x['from'], x['to'], W, H, min(W, H * OUT_W / OUT_H), sig['cams']) if x['game'] == 'follow' else None
            parts.append(f"{trim}[gs{i}];" + game_view(f'gs{i}', f'o{i}', x['game'], OUT_W, OUT_H, W, H, i, x.get('focus_x', 50), x.get('focus_y', 50), path))
            report.append(dict(x))
        elif x['show'].endswith('_full') and full_ok(cams[x['show'][0]], frame_cam(cams[x['show'][0]]['track'], x['from'], x['to'], OUT_H, W, H)):
            # the face IS the moment: the whole 9:16 is the cam, no gameplay
            crop = frame_cam(cams[x['show'][0]]['track'], x['from'], x['to'], OUT_H, W, H)
            parts.append(f"{trim},crop={crop[0]}:{crop[1]}:{crop[2]}:{crop[3]},scale={OUT_W}:{OUT_H}:flags=lanczos,"
                         f"unsharp=5:5:0.7:5:5:0.0,setsar=1[o{i}]")
            report.append({**x, 'crop': crop, 'zoom': round(OUT_W / crop[0], 1)})
        else:
            # (a full-face shot of a cam too small for it falls back to face + game)
            crop = frame_cam(cams[x['show'][0]]['track'], x['from'], x['to'], panel_h, W, H)
            parts.append(f"{trim},split=2[t{i}][g{i}];"
                         f"[t{i}]crop={crop[0]}:{crop[1]}:{crop[2]}:{crop[3]},scale={OUT_W}:{panel_h}:flags=lanczos,"
                         f"unsharp=5:5:0.7:5:5:0.0,setsar=1[tt{i}];"
                         + game_view(f'g{i}', f'gg{i}', x['game'], OUT_W, game_h, W, H, i, x.get('focus_x', 50), x.get('focus_y', 50),
                                     follow_path(cut, x['from'], x['to'], W, H, min(W, H * OUT_W / game_h), sig['cams']) if x['game'] == 'follow' else None) + ';'
                         f"[tt{i}][gg{i}]vstack=inputs=2[o{i}]")
            report.append({**x, 'crop': crop, 'zoom': round(OUT_W / crop[0], 1)})
        labels.append(f'[o{i}]')
    graph += ';'.join(parts) + ';' + ''.join(labels) + f'concat=n={n}:v=1:a=0[v]'
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', cut, '-filter_complex', graph, '-map', '[v]', '-map', '0:a',
                    '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', str(round(fps)),
                    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', out], check=True)
    print(json.dumps({'panel_h': panel_h, 'snapped': moves,
                      'shots': [{k: (round(v, 2) if isinstance(v, float) else v) for k, v in r.items()} for r in report]}, indent=1))
