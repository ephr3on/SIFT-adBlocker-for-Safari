# Linux only (WebKitGTK): apt install gir1.2-webkit2-4.1 python3-gi, then
#   python3 scripts/webkit-compile.py Blockers/*/blockerList.json
# Compiles Safari content-blocker JSON with WebKit's real ContentExtensions compiler (WebKitGTK).
import sys, os, time, json, tempfile, gi
gi.require_version('WebKit2', '4.1')
from gi.repository import WebKit2, GLib

store = WebKit2.UserContentFilterStore.new(tempfile.mkdtemp())
loop = GLib.MainLoop()
results = []
files = sys.argv[1:]

def run(i=0):
    if i == len(files):
        loop.quit(); return
    path = files[i]
    data = open(path, 'rb').read()
    t0 = time.time()
    def done(src, res):
        try:
            store.save_finish(res)
            results.append((path, 'OK', time.time() - t0, len(json.loads(data))))
        except GLib.Error as e:
            results.append((path, 'ERROR ' + e.message, time.time() - t0, len(json.loads(data))))
        run(i + 1)
    store.save(f'list{i}', GLib.Bytes.new(data), None, done)

GLib.idle_add(run)
loop.run()
for p, status, secs, n in results:
    print(f"{status:<10} {n:>7} rules  {secs:5.1f}s  {p}")
