#!/usr/bin/env python3
"""Pull verified assets into an independent local backup. Python standard library only."""
import argparse
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import unquote, urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

PATTERN = re.compile(r'/[ito]/20\d{2}/(?:0[1-9]|1[0-2])/p_[a-f0-9]{32}\.(?:jpg|png|gif|webp)')
SHA = re.compile(r'[a-f0-9]{64}')
LIMIT = 5 * 1024 * 1024
BLOCK = 64 * 1024


class GuardError(Exception):
    pass


def host_allowed(uri, host_suffixes):
    url = urlsplit(uri)
    return (url.scheme == 'https' and not url.username and not url.password
            and url.port in (None, 443) and bool(url.hostname)
            and any(url.hostname == h or url.hostname.endswith('.' + h) for h in host_suffixes))


def private_cnb_request(uri, slug, token):
    parts = slug.split('/')
    if (not 2 <= len(parts) <= 4 or any(
            p in ('.', '..') or not re.fullmatch(r'[A-Za-z0-9_.-]+', p) for p in parts)
            or not re.fullmatch(r'[!-~]{32,512}', token)):
        raise GuardError('私仓下载需要固定仓路径和独立只读凭据')
    url = urlsplit(uri)
    prefix = '/' + '/'.join(parts) + '/-/imgs/'
    if (url.scheme != 'https' or url.netloc != 'api.cnb.cool' or url.query or url.fragment
            or not url.path.startswith(prefix)):
        raise GuardError('拒绝非固定 CNB API 或仓库地址')
    remote_path = unquote(url.path[len(prefix):])
    if '..' in remote_path or not re.fullmatch(r'[A-Za-z0-9_-]+/[A-Za-z0-9_.-]+\.(?:png|jpe?g|gif|webp)',
                                               remote_path, re.I):
        raise GuardError('拒绝非法 CNB 私仓图片对象路径')
    return Request(uri, headers={'Authorization': 'Bearer ' + token})


class Redirects(HTTPRedirectHandler):
    def __init__(self, suffixes=()):
        self.suffixes = tuple(suffixes)

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not self.suffixes or not host_allowed(newurl, self.suffixes):
            raise GuardError('重定向目标不在已有 CNB/CDN 允许列表')
        # A source redirect receives no authorization or other private header.
        return super().redirect_request(Request(req.full_url), fp, code, msg, headers, newurl)


class Api:
    def __init__(self, endpoint, secret):
        parsed = urlsplit(endpoint)
        if (parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password
                or parsed.query or parsed.fragment or parsed.path != '/image-records' or len(secret) < 32):
            raise GuardError('备份接口应为 HTTPS /image-records，并配置专用读取与回报密钥')
        self.endpoint, self.secret = endpoint, secret
        self.opener = build_opener(Redirects())

    def request(self, params, payload=None):
        target = self.endpoint + '?' + urlencode({'backup-sync': '1', **params})
        data = json.dumps(payload).encode() if payload is not None else None
        req = Request(target, data=data, headers={'Authorization': 'Bearer ' + self.secret,
                                                 'Content-Type': 'application/json'})
        with self.opener.open(req, timeout=15) as stream:
            raw = stream.read(1_000_001)
        if len(raw) > 1_000_000:
            raise GuardError('清单响应过大')
        result = json.loads(raw)
        if result.get('code') != 0 or not isinstance(result.get('data'), dict):
            raise GuardError('备份接口未返回成功数据')
        return result['data']

    def take_job(self):
        return self.request({'job': '1'}, {'action': 'take'}).get('job')

    def finish_job(self, job, issues):
        self.request({'job': '1'}, {'action': 'finish', 'id': job['id'], 'issues': issues})

    def page(self, cursor):
        return self.request({'cursor': cursor})

    def ack(self, item):
        return self.request({}, {'path': item['path'], 'sha256': item['sha256']})


def checked_path(root, directory, relative):
    if not isinstance(relative, str) or not PATTERN.fullmatch(relative):
        raise GuardError('拒绝非法图片路径')
    root = root.resolve(strict=True)
    target = root.joinpath(directory, *relative.lstrip('/').split('/'))
    cursor = root
    for part in target.relative_to(root).parts:
        cursor /= part
        if cursor.is_symlink():
            raise GuardError('备份目录中存在符号链接')
    if not target.resolve().is_relative_to(root):
        raise GuardError('备份路径不在专用根目录')
    return target


def file_fingerprint(path):
    if not path.is_file() or path.is_symlink():
        return None
    hasher = hashlib.sha256()
    with path.open('rb') as stream:
        for data in iter(lambda: stream.read(BLOCK), b''):
            hasher.update(data)
    return hasher.hexdigest()


@contextmanager
def locked(root):
    lock = sqlite3.connect(root / 'sync-lock.sqlite', timeout=0)
    try:
        lock.execute('BEGIN EXCLUSIVE')
        yield
    finally:
        lock.rollback()
        lock.close()


@contextmanager
def db_at(root):
    db = sqlite3.connect(root / 'backup.sqlite', timeout=5)
    db.execute('PRAGMA journal_mode=WAL')
    db.executescript('''
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, digest TEXT NOT NULL, size INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, state TEXT NOT NULL, metadata TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_state(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(at INTEGER NOT NULL, path TEXT, action TEXT NOT NULL, detail TEXT);
    ''')
    try:
        with db:
            yield db
    finally:
        db.close()


def existing_valid(path, digest, size):
    return path.is_file() and path.stat().st_size == size and file_fingerprint(path) == digest


def save_file(stream, target, digest, size, throttle=0):
    target.parent.mkdir(parents=True, exist_ok=True)
    temp = None
    try:
        with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.part-', delete=False) as local:
            temp = Path(local.name)
            total = 0
            check = hashlib.sha256()
            start = time.monotonic()
            while data := stream.read(BLOCK):
                total += len(data)
                if total > size:
                    raise GuardError('下载体积超过清单')
                check.update(data)
                local.write(data)
                if throttle:
                    time.sleep(max(0, total / throttle - (time.monotonic() - start)))
            if total != size or check.hexdigest() != digest:
                raise GuardError('大小或 SHA-256 校验失败')
            local.flush()
            os.fsync(local.fileno())
        os.replace(temp, target)
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def sync_item(root, db, api, item, fetch, budget, floor, throttle):
    rel, digest, size = item.get('path'), item.get('sha256'), item.get('bytes')
    if not isinstance(digest, str) or not SHA.fullmatch(digest) or type(size) is not int or not 0 < size <= LIMIT:
        raise GuardError('清单校验信息不合法')
    target = checked_path(root, 'images', rel)
    trash = checked_path(root, 'quarantine', rel)
    old = db.execute('SELECT state, size, digest FROM files WHERE path=?', (rel,)).fetchone()
    state = 'active'
    if item.get('deletedAt') or item.get('public') is False:
        # Only an explicit tombstone can quarantine a file. Missing rows,
        # credentials, CDN 404 and sync failures never remove copies.
        state = 'deleted'
        if target.exists():
            trash.parent.mkdir(parents=True, exist_ok=True)
            if trash.exists():
                raise GuardError('隔离目录已有副本，保留两份并等待检查')
            os.replace(target, trash)
        if not trash.exists():
            size = 0
    else:
        if not existing_valid(target, digest, size):
            if existing_valid(trash, digest, size):
                target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(trash, target)
            else:
                used = db.execute('SELECT COALESCE(SUM(size),0) FROM files').fetchone()[0]
                add = size - (old[1] if old else 0)
                if used + add > budget or shutil.disk_usage(root).free - size < floor:
                    raise GuardError('备用空间达到预算或系统余量底线')
                with fetch(item['origin']) as stream:
                    save_file(stream, target, digest, size, throttle)
    metadata = {key: val for key, val in item.items() if key not in ('origin', 'backedUpAt')}
    db.execute('INSERT OR REPLACE INTO files VALUES(?,?,?,?,?,?)',
               (rel, digest, size, int(time.time()), state, json.dumps(metadata, ensure_ascii=False)))
    db.commit()  # record success even if the acknowledgement network call fails
    if state == 'active' and not item.get('backedUpAt'):
        api.ack(item)


def run_sync(root, api, fetch, budget, floor, throttle, max_pages, *, full=False):
    failures = 0
    with locked(root), db_at(root) as db:
        row = db.execute("SELECT value FROM sync_state WHERE key='cursor'").fetchone()
        cursor = '' if full or not row else row[0]
        seen = set()
        for _ in range(max_pages):
            if cursor in seen:
                raise GuardError('分页游标循环，已停止')
            seen.add(cursor)
            page = api.page(cursor)
            if not isinstance(page.get('files'), list) or len(page['files']) > 120:
                raise GuardError('清单格式错误')
            for record in page['files']:
                try:
                    sync_item(root, db, api, record, fetch, budget, floor, throttle)
                except (OSError, KeyError, ValueError, GuardError, HTTPError) as exc:
                    failures += 1
                    # Record a private category only, not auth headers or upstream URLs.
                    db.execute('INSERT INTO events VALUES(?,?,?,?)', (
                        int(time.time()), record.get('path'), 'sync-failed', type(exc).__name__))
            next_cursor = page.get('next')
            if not page.get('complete') and (not isinstance(next_cursor, str) or not next_cursor):
                raise GuardError('服务端未给出后续游标')
            cursor = '' if page.get('complete') else next_cursor
            db.execute("INSERT OR REPLACE INTO sync_state VALUES('cursor',?)", (cursor,))
            db.execute("INSERT OR REPLACE INTO sync_state VALUES('last_run',?)", (str(int(time.time())),))
            db.commit()
            if page.get('complete'):
                break
    return failures


def snapshot(root):
    directory = root / 'snapshots'
    directory.mkdir(exist_ok=True)
    if directory.is_symlink():
        raise GuardError('快照目录不能是链接')
    name = time.strftime('%Y-%m-%d', time.gmtime()) + '.json'
    with locked(root), db_at(root) as db:
        rows = db.execute('SELECT path,digest,size,state,metadata FROM files ORDER BY path').fetchall()
        blob = json.dumps({'version': 1, 'files': rows}, ensure_ascii=False, indent=2).encode('utf-8')
        import io
        save_file(io.BytesIO(blob), directory / name, hashlib.sha256(blob).hexdigest(), len(blob))
    return name


def verify(root):
    with locked(root), db_at(root) as db:
        return [rel for rel, digest, size, state in db.execute('SELECT path,digest,size,state FROM files')
                if size and not existing_valid(checked_path(root, 'images' if state == 'active'
                     else 'quarantine', rel), digest, size)]


def extract(root, rel, destination):
    # Read-only extraction for verified manual restoration; never writes CNB.
    if destination.exists():
        raise GuardError('输出文件已存在，不覆盖')
    with locked(root), db_at(root) as db:
        row = db.execute('SELECT digest,size,state FROM files WHERE path=?', (rel,)).fetchone()
        if not row or not row[1]:
            raise GuardError('没有已确认副本')
        digest, size, state = row
        source = checked_path(root, 'images' if state == 'active' else 'quarantine', rel)
        if not existing_valid(source, digest, size):
            raise GuardError('副本校验失败')
        with source.open('rb') as stream:
            save_file(stream, destination, digest, size)


def run_operator_job(root, api, sync_batch):
    job = api.take_job()
    if not job:
        return sync_batch()
    if job.get('kind') not in ('sync', 'verify') or not isinstance(job.get('id'), str):
        raise GuardError('拒绝不支持的作业')
    try:
        issues = len(verify(root)) if job['kind'] == 'verify' else sync_batch()
    except Exception:
        api.finish_job(job, 1)
        raise
    api.finish_job(job, issues)
    return issues


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('action', choices=('sync', 'reconcile', 'verify', 'snapshot', 'extract'))
    p.add_argument('--asset')
    p.add_argument('--output', type=Path)
    args = p.parse_args()
    root = Path(os.environ['IMGBED_BACKUP_ROOT'])
    if not root.is_absolute() or not root.is_dir() or root.is_symlink():
        raise GuardError('先配置独立、已创建且不是链接的 IMGBED_BACKUP_ROOT')
    if args.action == 'snapshot':
        print('已保存快照:', snapshot(root))
        return 0
    if args.action == 'verify':
        invalid = verify(root)
        print(json.dumps({'invalid': invalid}, ensure_ascii=False))
        return bool(invalid)
    if args.action == 'extract':
        if args.output is None or args.asset is None:
            raise GuardError('请指定 --asset 和 --output')
        extract(root, args.asset, args.output)
        return 0
    api = Api(os.environ['IMGBED_SYNC_URL'], os.environ.get('BACKUP_SYNC_SECRET', ''))
    hosts = tuple(filter(None, os.environ.get('IMGBED_CNB_HOST_SUFFIXES', 'cnb.cool').lower().split(',')))
    opener = build_opener(Redirects(hosts))
    private_opener = build_opener(Redirects())
    private_mode = os.environ.get('CNB_ASSET_READ_MODE') == 'private-api'

    def fetch(uri):
        if private_mode:
            req = private_cnb_request(uri, os.environ.get('IMGBED_CNB_SLUG', ''),
                                      os.environ.get('CNB_READ_TOKEN', ''))
            return private_opener.open(req, timeout=20)
        if urlsplit(uri).hostname == 'api.cnb.cool':
            raise GuardError('私仓 API 未按固定仓配置')
        if not host_allowed(uri, hosts):
            raise GuardError('图片源不在 CNB/CDN 允许列表')
        return opener.open(uri, timeout=20)

    budget = int(os.environ.get('IMGBED_BACKUP_BYTES', str(5 * 1024**3)))
    floor = int(os.environ.get('IMGBED_MIN_FREE_BYTES', str(5 * 1024**3)))
    throttle = int(os.environ.get('IMGBED_THROTTLE_BPS', str(256 * 1024)))
    def sync_batch():
        return run_sync(root, api, fetch, budget, floor, throttle,
                        100 if args.action == 'reconcile' else 4, full=args.action == 'reconcile')

    if args.action == 'sync' and os.environ.get('IMGBED_BACKUP_JOBS') == '1':
        failures = run_operator_job(root, api, sync_batch)
    else:
        failures = sync_batch()
    print(json.dumps({'failed': failures}))
    return bool(failures)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (sqlite3.Error, GuardError, OSError, KeyError, ValueError) as exc:
        detail = str(exc) if isinstance(exc, GuardError) else type(exc).__name__
        print('备份未完成：' + detail, file=sys.stderr)
        sys.exit(1)
