"""
The app's editor desk (Chats): what the reframe scripts are looking at right now, with the faces
they found and the window they'll keep, at most twice a second. server.js sets SLAYER_LIVE_DIR;
run by hand, nothing is written. Never stops a reframe.

    show(img_bgr, "Finding faces · 40%", boxes=[(x1, y1, x2, y2), ...], crop=(x, y, w, h))
"""
import os
import time

LIVE_DIR = os.environ.get("SLAYER_LIVE_DIR")
_last = 0.0


def show(img, label, boxes=(), crop=None, force=False):
    global _last
    if not LIVE_DIR or img is None or (not force and time.time() - _last < 0.5):
        return
    _last = time.time()
    try:
        import cv2
        im = img.copy()
        if crop:
            x, y, w, h = (max(0, int(v)) for v in crop)
            dim = (im * 0.35).astype(im.dtype)
            dim[y:y + h, x:x + w] = im[y:y + h, x:x + w]
            im = dim
            cv2.rectangle(im, (x, y), (x + w, y + h), (255, 255, 255), 4)
        for b in boxes:
            cv2.rectangle(im, (int(b[0]), int(b[1])), (int(b[2]), int(b[3])), (120, 220, 80), 4)
        h0, w0 = im.shape[:2]
        im = cv2.resize(im, (540, max(2, int(h0 * 540 / w0))))
        tmp = os.path.join(LIVE_DIR, "editor-live.tmp.jpg")
        cv2.imwrite(tmp, im, [cv2.IMWRITE_JPEG_QUALITY, 72])
        os.replace(tmp, os.path.join(LIVE_DIR, "editor-live.jpg"))
        with open(os.path.join(LIVE_DIR, "editor-live.tmp.txt"), "w") as f:
            f.write(label)
        os.replace(os.path.join(LIVE_DIR, "editor-live.tmp.txt"), os.path.join(LIVE_DIR, "editor-live.txt"))
    except Exception:
        pass
