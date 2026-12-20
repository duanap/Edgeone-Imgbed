import hashlib
import io
import sqlite3
import tempfile
import unittest
from pathlib import Path

import json
from recovery_plan import legacy_mapping, recovery_plan
from sync import GuardError, checked_path, extract, host_allowed, locked, private_cnb_request, run_operator_job, run_sync, snapshot, verify

PATH = '/i/2026/12/p_' + 'a' * 32 + '.png'
DATA = b'image-content-for-test'
DIGEST = hashlib.sha256(DATA).hexdigest()

def item(**overrides):
    return dict(path=PATH, sha256=DIGEST, bytes=len(DATA), origin='https://cnb.cool/owner/repo/mock', **overrides)

class Api:
    def __init__(self, rows):
        self.rows = rows
        self.acks = []
        self.reject_ack = False
    def page(self, cursor):
        return {'files': self.rows, 'complete': True, 'next': ''}
    def ack(self, entry):
        if self.reject_ack:
            raise GuardError('mock acknowledgement interrupted')
        self.acks.append(entry['sha256'])

class BackupTests(unittest.TestCase):
    def setUp(self):
        parent = Path(__file__).resolve().parents[2] / 'dev-data'
        parent.mkdir(exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=parent)
        self.root = Path(self.tmp.name)
        self.api = Api([item()])
        self.opens = 0
    def tearDown(self):
        self.tmp.cleanup()
    def fetch(self, _):
        self.opens += 1
        return io.BytesIO(DATA)
    def sync(self, fetch=None, budget=1000):
        return run_sync(self.root, self.api, fetch or self.fetch, budget, 0, 0, 2)
    def test_first_copy_ack_and_repeat_is_idempotent(self):
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.opens, 1)
        self.assertEqual(verify(self.root), [])
        self.assertEqual(checked_path(self.root, 'images', PATH).read_bytes(), DATA)
    def test_wrong_bytes_not_published_and_recovery(self):
        self.assertEqual(self.sync(lambda _: io.BytesIO(b'broken')), 1)
        self.assertFalse(checked_path(self.root, 'images', PATH).exists())
        self.assertFalse(self.api.acks)
        self.assertEqual(self.sync(), 0)
    def test_ack_failure_does_not_redownload(self):
        self.api.reject_ack = True
        self.assertEqual(self.sync(), 1)
        self.api.reject_ack = False
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.opens, 1)
        self.assertEqual(self.api.acks, [DIGEST])
    def test_empty_manifest_does_not_delete_and_explicit_delete_can_restore(self):
        self.assertEqual(self.sync(), 0)
        self.api.rows = []
        self.assertEqual(self.sync(), 0)
        self.assertTrue(checked_path(self.root, 'images', PATH).exists())
        self.api.rows = [item(deletedAt=1)]
        self.assertEqual(self.sync(), 0)
        self.assertFalse(checked_path(self.root, 'images', PATH).exists())
        self.assertTrue(checked_path(self.root, 'quarantine', PATH).exists())
        self.api.rows = [item()]
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.opens, 1)
    def test_storage_budget_stops_writes(self):
        self.assertEqual(self.sync(budget=1), 1)
        self.assertEqual(self.opens, 0)
        self.assertFalse(self.api.acks)
    def test_snapshot_does_not_include_remote_source_and_extract_verified_bytes(self):
        self.assertEqual(self.sync(), 0)
        path = self.root / 'snapshots' / snapshot(self.root)
        self.assertNotIn('cnb.cool', path.read_text())
        target = self.root / 'restored.png'
        extract(self.root, PATH, target)
        self.assertEqual(target.read_bytes(), DATA)
        with self.assertRaises(GuardError):
            extract(self.root, PATH, target)
    def test_reject_path_outside_asset_and_bad_source(self):
        with self.assertRaises(GuardError):
            checked_path(self.root, 'images', '/other/file.png')
        self.assertFalse(host_allowed('https://cnb.cool.example.invalid/a', ['cnb.cool']))
        self.assertTrue(host_allowed('https://cdn.cnb.cool/a', ['cnb.cool']))
        self.assertFalse(host_allowed('http://cnb.cool/a', ['cnb.cool']))
    def test_snapshot_recovery_plan_only_marks_verified_public_copies(self):
        self.api.rows = [item(public=True, id=PATH.split('/')[-1][:-4], name='test', createdAt=1)]
        self.assertEqual(self.sync(), 0)
        snap = self.root / 'snapshots' / snapshot(self.root)
        data = json.loads(snap.read_text())
        self.assertTrue(recovery_plan(data, self.root)['records'][0]['public'])
        checked_path(self.root, 'images', PATH).write_bytes(b'corrupt')
        report = recovery_plan(data, self.root)
        self.assertFalse(report['records'][0]['public'])
        self.assertEqual(report['skipped'][0]['reason'], 'unverified-copy')

    def test_legacy_plan_preserves_urls_and_tombstone_precedence(self):
        url = 'https://images.example.invalid/api/img/a.png?size=old'
        report = legacy_mapping([dict(id='a', url=url), dict(id='a', url=url, deletedAt=1),
                                 dict(id='a', url=url), dict(id='skip', url='https://example.invalid/raw.png')])
        self.assertEqual(report['links'], [{'legacyUrl': url, 'recordId': 'a', 'kind': 'main',
                                           'deleted': True, 'action': 'keep-hidden'}])

    def test_operator_worker_reports_real_corruption_and_rejects_unknown_work(self):
        self.assertEqual(self.sync(), 0)
        checked_path(self.root, 'images', PATH).write_bytes(b'corrupt')
        self.api.take_job = lambda: {'id': 'fixture', 'kind': 'verify'}
        reported = []
        self.api.finish_job = lambda job, issues: reported.append((job['id'], issues))
        self.assertEqual(run_operator_job(self.root, self.api, self.sync), 1)
        self.assertEqual(reported, [('fixture', 1)])
        self.api.take_job = lambda: {'id': 'fixture', 'kind': 'restore'}
        with self.assertRaises(GuardError):
            run_operator_job(self.root, self.api, self.sync)
        self.assertEqual(reported, [('fixture', 1)])

    def test_private_cnb_read_credential_only_goes_to_explicit_api_and_repo(self):
        token = 'short-lived-read-test-do-not-use-as-a-key'
        request = private_cnb_request('https://api.cnb.cool/owner/staging/-/imgs/opaque/object.png',
                                      'owner/staging', token)
        self.assertEqual(request.headers['Authorization'], 'Bearer ' + token)
        for target in ('https://api.cnb.cool.evil.invalid/owner/staging/-/imgs/opaque/object.png',
                       'https://cnb.cool/owner/staging/-/imgs/opaque/object.png',
                       'https://api.cnb.cool/owner/production/-/imgs/opaque/object.png',
                       'https://api.cnb.cool/owner/staging/-/imgs/opaque/%2e%2e/object.png',
                       'https://api.cnb.cool/owner/staging/-/imgs/opaque/object.png?redirect=any'):
            with self.assertRaises(GuardError):
                private_cnb_request(target, 'owner/staging', token)

    def test_two_processes_cannot_acquire_lock(self):
        with locked(self.root):
            with self.assertRaises(sqlite3.OperationalError):
                with locked(self.root):
                    pass

if __name__ == '__main__':
    unittest.main()
