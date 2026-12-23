"""Local-only adaptation for the disk standby drill. Never use on a public endpoint."""
import os
from pathlib import Path
import re
import sys
import tempfile
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'ops' / 'backup'))
from sync import Api, Redirects, run_sync, verify

base, directory, phase = sys.argv[1:]
url = urlsplit(base)
root = Path(directory).resolve(strict=True)
expected_counts = {'initial': (4, 0), 'withdrawn': (1, 3), 'restored': (4, 0)}
fixture_files = {'images', 'quarantine', 'backup.sqlite', 'sync-lock.sqlite'}
if (url.scheme != 'http' or url.netloc != f'127.0.0.1:{url.port}' or not url.port
        or url.path != '/' or url.query or url.fragment or not root.name.startswith('imgbed-disk-drill-')
        or root.parent != Path(tempfile.gettempdir()).resolve() or not root.is_dir()
        or phase not in expected_counts
        or any(item.is_symlink() or item.name not in fixture_files for item in root.iterdir())
        or (phase == 'initial' and any(root.iterdir()))):
    raise SystemExit('fixture must use a dedicated temporary directory and loopback')

opener = build_opener(ProxyHandler({}), Redirects())

class LocalApi(Api):
    def __init__(self):
        # Production Api intentionally rejects HTTP. Only this loopback fixture adapts transport.
        self.endpoint = base + 'image-records'
        self.secret = os.environ['FIXTURE_WORKER_SECRET']
        self.opener = opener

def fetch(source):
    match = re.fullmatch(r'https://api\.cnb\.cool/mock-owner/mock-repo/-/imgs/(qa_\d{4}/opaque\.png)', source)
    if not match:
        raise ValueError('unexpected synthetic origin')
    return opener.open(Request(base + '_fixture/source/' + match[1], headers={
        'Authorization': 'Bearer ' + os.environ['FIXTURE_READ_SECRET']
    }), timeout=5)

if run_sync(root, LocalApi(), fetch, 1_000_000, 0, 0, 2) or verify(root):
    raise SystemExit('disk synchronization or integrity check failed')
counts = tuple(len(list((root / folder).rglob('*.png'))) for folder in ('images', 'quarantine'))
if counts != expected_counts[phase]:
    raise SystemExit(f'unexpected active/quarantine file counts for {phase}: {counts}')
print(f'Python disk standby {phase}: {counts[0]} active, {counts[1]} quarantined')
