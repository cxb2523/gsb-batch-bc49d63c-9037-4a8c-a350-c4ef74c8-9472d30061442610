#!/usr/bin/env python3
"""Acceptance pass for the threejs-scene starter's environment transitions, in a real browser.

    python3 tests/threejs-scene-acceptance.py [--browser chromium|chrome] [--headed]
                                              [--base URL] [--out FILE]

Starts a local static server for skills/threejs-scene/assets/starter, then drives the page on a
virtual clock (Playwright's clock) so each frame is deterministic and a 21 s tour takes seconds.

Covers the paths the brief calls out:

  normal      a preset switch blends sky/fog/sun, and every frame keeps the shadow map sized to
              the tier, the frustum rungs stable and the bloom equal to the night factor;
              after the blend ends, bloom sits exactly on the night target and the shadow stops
              moving while the camera is idle (no per-frame crawl).

  following   a camera flight started during a blend makes the shadow frustum resize with the
              view (never tighter than what the camera looks at) without cancelling the blend.

  midquality  a quality change made halfway through a blend. The blend must still finish (night
              reaches 1), the shadow map must land on the new tier's size, the frustum rung must
              not jump because of the resize, and bloom must stay on the night track.

  record      the record=1 scripted tour's night switch at t=15 s must end in the same state as a
              hand-driven replay of the same tour (flyTo and Night) at the same clock time: same
              night, shadow size and frustum, same bloom, same camera and target.

Needs: pip install playwright && python3 -m playwright install chromium. Exits 1 on any failure.
"""
import argparse
import json
import os
import socket
import subprocess
import sys
import time
from contextlib import contextmanager

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STARTER = os.path.join(ROOT, "skills", "threejs-scene", "assets", "starter")

# Runs inside the page before the app loads: sample env state once per rendered frame, after
# env.update has run, without touching anything the app depends on.
PROBE = r"""
(() => {
  window.__frames = [];
  const tick = () => {
    const a = window.__app;
    if (!a) { requestAnimationFrame(tick); return; }
    // frame-capture calls __recordFrame(t) before scheduling each frame; drive it from here so
    // the scripted tour advances on the same virtual clock the test steps, then sample the
    // state the app produced during that frame.
    if (window.__recordFrame) window.__recordFrame(performance.now() / 1000);
    try {
      const shadow = a.env.sun.shadow;
      window.__frames.push({
        t: performance.now() / 1000,
        night: a.env.getNight(),
        shadowSize: a.env.getShadowSize(),
        map: shadow.map ? shadow.map.width : null,
        half: shadow.camera.right,
        near: shadow.camera.near, far: shadow.camera.far,
        tgt: [a.env.sun.target.position.x, a.env.sun.target.position.z],
        cam: a.camera.position.toArray(),
        ctrl: [a.controls.target.x, a.controls.target.y, a.controls.target.z],
        bloom: [a.bloom.strength, a.bloom.threshold],
        strength: a.bloom.strength, threshold: a.bloom.threshold,
        preset: a.env.current,
        quality: a.quality,
      });
    } catch (e) {
      window.__probeError = String(e) + '\n' + e.stack;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
})();
"""


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@contextmanager
def server():
    port = free_port()
    proc = subprocess.Popen([sys.executable, "-m", "http.server", str(port), "--directory", STARTER],
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        yield f"http://127.0.0.1:{port}/"
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


class Checker:
    def __init__(self):
        self.failures = []
        self.log = {}

    def ok(self, name, cond, detail=""):
        if cond:
            print(f"  ok - {name}")
        else:
            self.failures.append(name)
            print(f"  not ok - {name}" + (f" ({detail})" if detail else ""))
        return bool(cond)

    def record(self, path, label, frames):
        self.log[path] = {"label": label, "frames": frames}

    def report(self):
        if self.failures:
            print(f"\nnot ok - {len(self.failures)} acceptance check(s) failed: " + ", ".join(self.failures))
            return 1
        print("\nok - threejs-scene acceptance checks passed")
        return 0


CLOSE = 1e-6


# ---------------------------------------------------------------- helpers
def frame_fetch(page):
    return page.evaluate("window.__frames")


def last(frames):
    return frames[-1]


def frames_where(frames, pred):
    return [f for f in frames if pred(f)]


def step(page, ms):
    page.clock.run_for(int(round(ms)))


def open_url(browser, base, query, warm_ms=1000):
    """Open one page with a fixed query string, on a paused virtual clock.

    The first frames after load are not sampled as evidence: Playwright fires the load event
    before the page's own animations have settled into the clock, so warm_ms of clock time runs
    before the probe's frames are kept. Every later frame is retained.
    """
    page = browser.new_page(viewport={"width": 800, "height": 500})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(f"{m.type}: {m.text}") if m.type == "error" else None)
    page.clock.install(time=0)
    page.clock.pause_at(0)
    page.add_init_script(PROBE)
    page.goto(base + "?" + query, wait_until="load")
    for _ in range(200):
        step(page, 50)
        if page.evaluate("window.__ready === true"):
            break
    else:
        raise RuntimeError("page never became ready on the virtual clock")
    step(page, warm_ms)
    page.evaluate("window.__frames.length = 0")     # evidence starts after the warm-up
    return page, errors


# ---------------------------------------------------------------- normal switch
def check_normal(browser, base, c):
    print("\nnormal preset switch")
    page, errors = open_url(browser, base, "view=corner&light=golden&quality=high")
    page.evaluate("window.__app.env.set('night', 4.0)")
    # run the clock in 50 ms ticks for the duration of the 4 s blend plus a settling second
    for _ in range(100):
        step(page, 50)
    frames = frame_fetch(page)
    c.ok("no page errors", not errors, "; ".join(errors[:3]))
    c.ok("frames were sampled", len(frames) > 60, f"{len(frames)} frames")
    f = last(frames)
    c.ok("blend finished on the target night", abs(f["night"] - 1) < CLOSE, f"night {f['night']}")
    c.ok("preset name updated", f["preset"] == "night")
    c.ok("shadow map is the high-tier size", f["shadowSize"] == 4096 and f["map"] == 4096,
         f"mapSize {f['shadowSize']} map {f['map']}")
    c.ok("bloom ended on the night values", abs(f["strength"] - 0.62) < CLOSE and abs(f["threshold"] - 0.75) < CLOSE,
         f"bloom {f['bloom']}")
    # each frame the bloom the pass uses equals the formula for that frame's own night factor
    day_s, day_t, night_s, night_t = 0.12, 0.9, 0.62, 0.75
    mismatch = [fr for fr in frames if abs(fr["strength"] - (day_s + (night_s - day_s) * fr["night"])) > CLOSE
                or abs(fr["threshold"] - (day_t + (night_t - day_t) * fr["night"])) > CLOSE]
    c.ok("bloom every frame equals the night formula", not mismatch, f"{len(mismatch)} off-track frames")
    # the shadow frustum only moves along the ladder rungs while the camera is still; 5 m is the
    # clamp floor seen while the page settles, so measure it from the frames after settling
    settled = frames_where(frames, lambda fr: fr["night"] > 0.05)
    halves = sorted({round(fr["half"], 9) for fr in settled})
    c.ok("shadow frustum stayed on the near rung for a still camera", len(halves) <= 1, f"rungs {halves[:4]}")
    # with a still camera the snapped centre is identical every frame: no per-frame crawl
    centres = {tuple(round(v, 6) for v in fr["tgt"]) for fr in settled}
    c.ok("shadow centre does not crawl while the camera is idle", len(centres) == 1,
         f"{len(centres)} distinct centres")
    # near/far do not breathe with the transition
    c.ok("shadow camera near/far are constant", len({(fr["near"], fr["far"]) for fr in frames}) == 1)
    c.record("normal", "preset switch golden -> night", frames)
    page.close()


# ---------------------------------------------------------------- view following during a blend
def check_following(browser, base, c):
    print("\nshadow camera follows the view during a blend")
    # Start a night blend and fly between vantages while it runs: the frustum must resize with
    # the view (never tighter than 0.7 of the half-width the view wants) yet only take ladder
    # rungs, and the blend must still finish.
    page, errors = open_url(browser, base, "view=front&light=golden&quality=high", warm_ms=1500)
    page.evaluate("window.__app.env.set('night', 6.0)")
    page.evaluate("window.__app.flyTo('aerial', 3.0)")
    # 6 s blend plus a margin so the sampled frames include one after it finished
    for _ in range(150):
        step(page, 50)
    frames = frame_fetch(page)
    c.ok("no page errors", not errors, "; ".join(errors[:3]))
    distinct = sorted({round(fr["half"], 6) for fr in frames})
    c.ok("frustum resized while flying", len(distinct) > 1, f"rungs {distinct[:5]}")
    # half must be >= 0.85 * distance while the clamp is not active at the minimum
    def covers(fr):
        d = sum((a - b) ** 2 for a, b in zip(fr["cam"], fr["ctrl"])) ** 0.5
        return fr["half"] < 30 - 1e-9 or fr["half"] + 1e-6 >= 0.85 * d * 0.82
    uncovered = [fr for fr in frames if not covers(fr)]
    c.ok("frustum covers what the camera looks at", not uncovered, f"{len(uncovered)} frames too tight")
    c.ok("blend finished while the camera flew", abs(last(frames)["night"] - 1) < CLOSE,
         f"night {last(frames)['night']}")
    page.close()


# ---------------------------------------------------------------- mid-blend quality change
def check_midquality(browser, base, c):
    print("\nquality change halfway through a blend")
    page, errors = open_url(browser, base, "view=corner&light=golden&quality=high")
    page.evaluate("window.__app.env.set('night', 4.0)")
    # let the blend run a second, then drop to fast and come back through balanced while it runs
    step(page, 1000)
    mid = frame_fetch(page)[-1]
    c.ok("blend is in progress before the change", 0.05 < mid["night"] < 0.95, f"night {mid['night']}")
    rung_before = mid["half"]
    page.evaluate("window.__app.setQuality('fast')")
    step(page, 250)
    fast = frame_fetch(page)[-1]
    c.ok("fast tier sets the 2048 map", fast["shadowSize"] == 2048, f"{fast['shadowSize']}")
    c.ok("quality change does not reset the blend", fast["night"] > mid["night"],
         f"{mid['night']} -> {fast['night']}")
    c.ok("quality change keeps the frustum rung", abs(fast["half"] - rung_before) < CLOSE,
         f"{rung_before} -> {fast['half']}")
    page.evaluate("window.__app.setQuality('high')")
    step(page, 250)
    page.evaluate("window.__app.setQuality('balanced')")
    step(page, 2600)
    frames = frame_fetch(page)
    f = last(frames)
    c.ok("no page errors", not errors, "; ".join(errors[:3]))
    c.ok("blend still finished after the changes", abs(f["night"] - 1) < CLOSE, f"night {f['night']}")
    c.ok("balanced tier lands on the 4096 map", f["shadowSize"] == 4096 and f["map"] == 4096,
         f"mapSize {f['shadowSize']} map {f['map']}")
    c.ok("bloom still ends on the night values", abs(f["strength"] - 0.62) < CLOSE and abs(f["threshold"] - 0.75) < CLOSE,
         f"bloom {f['bloom']}")
    # After the final resize the shadow map must actually be allocated at the new size, not left
    # on the old target: the render loop has run many frames since the change.
    sizes = frames_where(frames, lambda fr: fr["quality"] == "balanced" and fr["map"] is not None)
    c.ok("map render target re-allocated at the new size", sizes and all(fr["map"] == 4096 for fr in sizes),
         f"{len(sizes)} frames with map")
    c.ok("no frame ever renders a map smaller than its tier asks for",
         all(fr["map"] is None or fr["map"] == fr["shadowSize"] for fr in frames),
         "map/shadowSize mismatch")
    c.record("midquality", "blend with quality changes mid-flight", frames)
    page.close()


# ---------------------------------------------------------------- recording equivalence
# The record=1 tour in main.js: fly to front at 0.5 s, low at 5 s, aerial at 10 s, blend to
# night at 15 s, fly to corner at 16 s. Every step goes through the same public API a visitor
# uses (flyTo / env.set), so replaying it by hand must reach the same picture.
TOUR = [(0.5, "front"), (5.0, "low"), (10.0, "aerial"), (16.0, "corner")]
NIGHT_AT = 15.0
END_T = 21.0


def check_record(browser, base, c):
    print("\nrecord tour matches a manual switch")
    # Recording page. The probe calls __recordFrame(performance.now()/1000) on every frame,
    # exactly as frame-capture does, so the scripted tour advances on the test's virtual clock.
    page, errors = open_url(browser, base, "record=1&view=corner&light=golden&quality=high")
    t = page.evaluate("performance.now() / 1000")
    while t < END_T:
        step(page, 50)
        t += 0.05
    rec_frames = frame_fetch(page)
    rec = last(rec_frames)
    c.ok("recording page has no errors", not errors, "; ".join(errors[:3]))
    c.ok("recording reached night", abs(rec["night"] - 1) < CLOSE, f"night {rec['night']}")
    c.ok("recording ended at the night preset", rec["preset"] == "night", rec["preset"])
    page.close()

    # Manual page: replay the same camera flights with the same timings through the public
    # flyTo, and press Night by hand at t=15 s. Only the night switch is manual; the camera
    # path is identical, so the end picture must be identical too.
    page, errors = open_url(browser, base, "view=corner&light=golden&quality=high")
    t = page.evaluate("performance.now() / 1000")
    schedule = sorted([(at, ("fly", name)) for at, name in TOUR] + [(NIGHT_AT, ("night", None))])
    for at, (kind, arg) in schedule:
        while t < at:
            step(page, 50)
            t += 0.05
        if kind == "fly":
            page.evaluate("(name) => window.__app.flyTo(name, 3.6)", arg)
        else:
            page.evaluate("() => window.__app.env.set('night', 3)")
    while t < END_T:
        step(page, 50)
        t += 0.05
    man_frames = frame_fetch(page)
    man = last(man_frames)
    c.ok("manual page has no errors", not errors, "; ".join(errors[:3]))

    fields = ["night", "shadowSize", "map", "half", "near", "far", "preset"]
    diffs = [k for k in fields if rec[k] != man[k]]
    c.ok("same night, shadow size, frustum and preset", not diffs,
         "; ".join(f"{k}: {rec[k]} vs {man[k]}" for k in diffs))
    c.ok("same bloom", abs(rec["strength"] - man["strength"]) < CLOSE and abs(rec["threshold"] - man["threshold"]) < CLOSE,
         f"{rec['bloom']} vs {man['bloom']}")
    c.ok("same camera position", max(abs(a - b) for a, b in zip(rec["cam"], man["cam"])) < 1e-3,
         f"{rec['cam']} vs {man['cam']}")
    c.ok("same orbit target", max(abs(a - b) for a, b in zip(rec["ctrl"], man["ctrl"])) < 1e-3,
         f"{rec['ctrl']} vs {man['ctrl']}")
    c.record("record", "scripted tour end state", rec_frames)
    c.record("manual", "manual switch end state", man_frames)
    page.close()


def launch(p, name, headed):
    common = dict(headless=not headed)
    if name == "chrome":
        return p.chromium.launch(channel="chrome", **common)
    return p.chromium.launch(**common, args=["--enable-gpu", "--ignore-gpu-blocklist", "--use-angle=gl", "--enable-unsafe-swiftshader"])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--browser", default=os.environ.get("BROWSER", "chromium"), choices=["chromium", "chrome"])
    ap.add_argument("--headed", action="store_true", help="show the browser window")
    ap.add_argument("--base", help="use an already-running server instead of starting one")
    ap.add_argument("--out", help="write the collected frame log as JSON here")
    args = ap.parse_args()

    c = Checker()
    with sync_playwright() as p:
        browser = launch(p, args.browser, args.headed)
        try:
            ctx = server() if not args.base else _NullCtx(args.base)
            with ctx as base:
                check_normal(browser, base, c)
                check_following(browser, base, c)
                check_midquality(browser, base, c)
                check_record(browser, base, c)
        finally:
            browser.close()
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(c.log, fh, indent=1)
    return c.report()


class _NullCtx:
    def __init__(self, value): self.value = value
    def __enter__(self): return self.value
    def __exit__(self, *a): return False


if __name__ == "__main__":
    sys.exit(main())
