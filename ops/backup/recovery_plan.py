#!/usr/bin/env python3
"""Produce an offline recovery or legacy URL mapping plan. It never calls a provider."""
import argparse
import json
from pathlib import Path
import re
from urllib.parse import urlsplit

from sync import PATTERN, SHA, GuardError, checked_path, existing_valid

LEGACY = re.compile(r'^/api/img/[^?#]+?\.(?:webp|gif|jpe?g|png)$', re.I)


def legacy_mapping(document):
    items = document if isinstance(document, list) else document.get('records', [])
    if not isinstance(items, list):
        raise GuardError('旧索引应是 records 列表')
    links = {}
    for record in items:
        if not isinstance(record, dict):
            continue
        for kind, field in (('main', 'url'), ('original', 'originalUrl'), ('thumbnail', 'thumbnailUrl')):
            link = record.get(field)
            if not isinstance(link, str):
                continue
            parsed = urlsplit(link)
            if not LEGACY.fullmatch(parsed.path) or parsed.scheme not in ('', 'https', 'http') or parsed.username or parsed.password:
                continue
            old = links.get(link)
            deleted = bool(record.get('deletedAt')) or bool(old and old['deleted'])
            links[link] = {'legacyUrl': link, 'recordId': record.get('id'), 'kind': kind,
                           'deleted': deleted, 'action': 'keep-hidden' if deleted else 'verify-before-backfill'}
    return {'version': 1, 'mode': 'legacy-dry-run', 'links': list(links.values())}


def recovery_plan(document, root):
    if document.get('version') != 1 or not isinstance(document.get('files'), list):
        raise GuardError('未知快照结构')
    records = {}
    skipped = []
    for row in document['files']:
        if not isinstance(row, list) or len(row) != 5:
            raise GuardError('快照文件记录长度错误')
        path, digest, size, state, raw_metadata = row
        if not isinstance(path, str) or not PATTERN.fullmatch(path) or not isinstance(digest, str) or not SHA.fullmatch(digest):
            raise GuardError('快照校验字段错误')
        meta = json.loads(raw_metadata)
        if meta.get('path') != path or meta.get('sha256') != digest:
            raise GuardError('快照对象与元数据不一致')
        parts = path.split('/')
        record_id = parts[-1].split('.')[0]
        if meta.get('id') != record_id:
            raise GuardError('快照 ID 与 URL 不一致')
        rec = records.setdefault(record_id, {'id': record_id, 'name': meta.get('name'),
                                 'createdAt': meta.get('createdAt'), 'width': meta.get('width'),
                                 'height': meta.get('height'), 'public': True, 'assets': []})
        if state != 'active' or meta.get('deletedAt') or meta.get('public') is not True:
            rec['public'] = False
            rec['deletedAt'] = meta.get('deletedAt')
            skipped.append({'path': path, 'reason': 'keep-hidden'})
            continue
        file = checked_path(root, 'images', path)
        if type(size) is not int or not size or not existing_valid(file, digest, size):
            rec['public'] = False
            skipped.append({'path': path, 'reason': 'unverified-copy'})
            continue
        rec['assets'].append({'path': path, 'sha256': digest, 'bytes': size,
                              'mime': meta.get('mime'), 'source': meta.get('source')})
    for value in records.values():
        if not any(a['path'].startswith('/i/') for a in value['assets']):
            value['public'] = False
    return {'version': 1, 'mode': 'snapshot-dry-run', 'records': list(records.values()), 'skipped': skipped}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['legacy', 'snapshot'])
    parser.add_argument('input', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--root', type=Path, help='backup root (snapshot only)')
    args = parser.parse_args()
    try:
        document = json.loads(args.input.read_text(encoding='utf-8'))
        if args.mode == 'snapshot' and args.root is None:
            raise GuardError('需要指定独立备份根 --root')
        report = legacy_mapping(document) if args.mode == 'legacy' else recovery_plan(document, args.root)
        with args.output.open('x', encoding='utf-8') as stream:
            json.dump(report, stream, ensure_ascii=False, indent=2)
            stream.write('\n')
    except (GuardError, OSError, ValueError) as exc:
        parser.exit(1, ('恢复计划未生成：' + (str(exc) if isinstance(exc, GuardError) else type(exc).__name__) + '\n'))
    return 0

if __name__ == '__main__':
    main()
