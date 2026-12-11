#!/usr/bin/env python3
"""Taste 命令行：经 Lab 入口连接服务器上的素材库，由 lab 提供地址和个人密钥。"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

HELP = """常用：
  lab taste list | search <关键词> | show <内容组> | tags | staged | trash | forms
  lab taste import <文件...> [--copy] [--title ...] [--note ...] [--tag ...]
  lab taste --request-id <编号> <命令>   连接中断后用原编号重试同一写入

import 与 asset add 在服务器入库后删除本机源文件，--copy 保留。"""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_):
        return None


class Client:
    def __init__(self, request_id=None):
        try:
            self.base = os.environ['LAB_URL'].rstrip('/') + '/taste'
            self.key = os.environ['LAB_KEY']
        except KeyError:
            sys.exit('请通过 lab taste 运行。')
        self.request_id = request_id

    def call(self, path, method='GET', body=None, content_type='application/json', write=None):
        write = method != 'GET' if write is None else write
        headers = {'Authorization': 'Bearer ' + self.key}
        if body is not None:
            headers['Content-Type'] = content_type
            if not isinstance(body, bytes):
                body = json.dumps(body).encode()
        rid = (self.request_id or str(uuid.uuid4())) if write else None
        if rid:
            headers['Idempotency-Key'] = rid
        request = urllib.request.Request(self.base + path, data=body, method=method, headers=headers)
        try:
            with urllib.request.build_opener(NoRedirect()).open(request, timeout=45) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            try:
                message = json.load(error).get('error', '请求被服务器拒绝')
            except ValueError:
                message = '请求被服务器拒绝'
            sys.exit(f'{message}（HTTP {error.code}{f"，请求编号 {rid}" if rid else ""}）')
        except (OSError, ValueError):
            if rid:
                sys.exit(f'连接未完成，写入结果待核对。请求编号：{rid}\n'
                         f'恢复连接后，用 lab taste --request-id {rid} 重试同一命令；导入源文件已保留。')
            sys.exit('连不上 Taste 服务，请检查网络。')


def multipart(fields, files):
    boundary = uuid.uuid4().hex
    chunks = []
    for name, value in fields:
        chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    for name, data in files:
        chunks.append(f'--{boundary}\r\nContent-Disposition: form-data; name="files"; '
                      f"filename*=UTF-8''{urllib.parse.quote(name)}\r\n"
                      'Content-Type: application/octet-stream\r\n\r\n'.encode() + data + b'\r\n')
    chunks.append(f'--{boundary}--\r\n'.encode())
    return b''.join(chunks), 'multipart/form-data; boundary=' + boundary


def import_files(client, paths, copy, title=None, note=None, tags=(), item=None):
    """先按哈希预检重复，再上传；服务器确认入库后，源文件内容未变才删除。"""
    files = [(Path(p), Path(p).read_bytes()) for p in paths]
    hashes = [hashlib.sha256(data).hexdigest() for _, data in files]
    if len(set(hashes)) != len(hashes):
        sys.exit('本次导入包含重复文件。')
    if not client.request_id:
        duplicates = client.call('/api/assets/check-hashes', 'POST', {'hashes': hashes}, write=False)['duplicates']
        if duplicates:
            hit = duplicates[0]
            sys.exit(f'重复文件已存在：{files[hashes.index(hit["sha256"])][0].name}（文件 {hit["assetId"]}）')
    fields = [(k, v) for k, v in (('title', title), ('note', note), ('itemId', item)) if v is not None]
    if tags:
        fields.append(('tags', json.dumps(list(tags), ensure_ascii=False)))
    body, content_type = multipart(fields, [(path.name, data) for path, data in files])
    result = client.call('/api/import/uploads', 'POST', body, content_type)
    if not copy:
        kept = []
        for (path, _), digest in zip(files, hashes):
            try:
                if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                    raise OSError
                path.unlink()
            except OSError:
                kept.append(str(path))
        if kept:
            print(json.dumps(result, ensure_ascii=False, indent=2))
            sys.exit('内容已导入，但源文件已变化或未能移除：' + '、'.join(kept))
    return result


SNAPSHOT = 'import sqlite3, sys\nsqlite3.connect(sys.argv[1]).backup(sqlite3.connect(sys.argv[2]))\n'


def backup(host, destination):
    """数据库每次留一份带时间的快照，素材与预览只增不删，任一快照配上同目录素材即可恢复。"""
    stamp = time.strftime('%Y%m%d-%H%M%S')
    runtime = '.local/share/taste'
    remote = f'{runtime}/.incoming/backup-{stamp}.sqlite'
    ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR']
    rsync = ['rsync', '-a', '-e', ' '.join(ssh)]
    snapshot = destination / 'db' / f'taste-{stamp}.sqlite'
    for name in ('files', 'previews', 'db'):
        (destination / name).mkdir(mode=0o700, parents=True, exist_ok=True)
    subprocess.run([*ssh, host, 'python3 - ' + shlex.join([f'{runtime}/db/taste.sqlite', remote])],
                   input=SNAPSHOT, text=True, check=True)
    try:
        for name in ('files', 'previews'):
            subprocess.run([*rsync, f'{host}:{runtime}/{name}/', f'{destination / name}/'], check=True)
        subprocess.run([*rsync, f'{host}:{remote}', str(snapshot)], check=True)
    finally:
        subprocess.run([*ssh, host, 'rm -f ' + shlex.quote(remote)], check=True)
    return {'destination': str(destination), 'snapshot': str(snapshot),
            'snapshots': len(list((destination / 'db').glob('*.sqlite'))),
            'assets': len(list((destination / 'files').iterdir()))}


def parser():
    p = argparse.ArgumentParser(prog='lab taste', description='查看和整理 Taste 素材库',
                                epilog=HELP, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--request-id', type=uuid.UUID, help='连接中断后用原编号重试同一写入')
    sub = p.add_subparsers(dest='cmd')

    def fields(s, title=True):
        if title:
            s.add_argument('--title')
        s.add_argument('--note')
        s.add_argument('--tag', action='append', default=[])

    sub.add_parser('open', help='在浏览器打开素材库')
    sub.add_parser('doctor', help='验证连接和个人密钥')
    for name in ('list', 'tags', 'staged', 'forms'):
        sub.add_parser(name)
    sub.add_parser('search').add_argument('query', nargs='+')
    sub.add_parser('show').add_argument('item')
    fields(sub.add_parser('create', help='新建空内容组'))
    s = sub.add_parser('import', help='上传文件为新内容组')
    s.add_argument('paths', nargs='+'); s.add_argument('--copy', action='store_true'); fields(s)
    s = sub.add_parser('link', help='收藏网站或重新截图')
    s.add_argument('action', choices=('add', 'recapture')); s.add_argument('target'); fields(s)
    s = sub.add_parser('update', help='修改内容组；--url 传空字符串可清空网址')
    s.add_argument('item'); s.add_argument('--title'); s.add_argument('--note')
    s.add_argument('--tags', help='逗号分隔，整体替换'); s.add_argument('--url')
    s = sub.add_parser('layout', help='设置素材在画布上的位置和尺寸')
    s.add_argument('asset')
    for name in ('x', 'y', 'width', 'height'):
        s.add_argument('--' + name, type=float, required=True)
    s = sub.add_parser('form', help='管理形态清单；remove 不动内容组上的同名标签')
    s.add_argument('action', choices=('add', 'remove')); s.add_argument('name', nargs='+'); s.add_argument('--desc', default='')
    s = sub.add_parser('trash', help='查看废纸篓；empty --permanently 永久清空')
    s.add_argument('action', nargs='?', choices=('empty',)); s.add_argument('--permanently', action='store_true')
    s = sub.add_parser('item', help='内容组排序、移入或移出废纸篓')
    s.add_argument('action', choices=('front', 'before', 'reorder', 'trash', 'restore')); s.add_argument('ids', nargs='+')
    s = sub.add_parser('asset', help='添加、移动、改名、裁边或删除素材')
    s.add_argument('action', choices=('add', 'move', 'rename', 'trash', 'restore', 'crop'))
    s.add_argument('target', help='add 时为内容组，其余为素材'); s.add_argument('rest', nargs='*')
    s.add_argument('--copy', action='store_true')
    s = sub.add_parser('backup', help='把服务器素材库拉回本机：数据库留时间快照，素材只增不删')
    s.add_argument('host', nargs='?', default='lab')
    s.add_argument('--to', type=Path, default=Path.home() / 'Backups/amon-lab/taste')
    return p


def run(args, client):
    q = urllib.parse.quote
    cmd = args.cmd
    if cmd in ('list', 'tags', 'staged', 'forms'):
        return client.call('/api/' + ('items' if cmd == 'list' else cmd))
    if cmd == 'search':
        return client.call('/api/items?q=' + q(' '.join(args.query)))
    if cmd == 'show':
        return client.call('/api/items/' + q(args.item))
    if cmd == 'create':
        return client.call('/api/items', 'POST', {'title': args.title or '', 'note': args.note or '', 'tags': args.tag})
    if cmd == 'import':
        return import_files(client, args.paths, args.copy, args.title, args.note or '', args.tag)
    if cmd == 'link' and args.action == 'add':
        return client.call('/api/links', 'POST', {'url': args.target, 'title': args.title, 'note': args.note, 'tags': args.tag})
    if cmd == 'link':
        return client.call(f'/api/items/{q(args.target)}/recapture', 'POST', {})
    if cmd == 'update':
        tags = None if args.tags is None else [t.strip() for t in args.tags.split(',') if t.strip()]
        patch = {'title': args.title, 'note': args.note, 'tags': tags, 'url': args.url}
        return client.call('/api/items/' + q(args.item), 'PATCH', {k: v for k, v in patch.items() if v is not None})
    if cmd == 'layout':
        return client.call('/api/assets/' + q(args.asset), 'PATCH',
                           {k: getattr(args, k) for k in ('x', 'y', 'width', 'height')})
    if cmd == 'form':
        name = ' '.join(args.name)
        if args.action == 'add':
            return client.call('/api/forms', 'POST', {'name': name, 'description': args.desc})
        return client.call('/api/forms/' + q(name), 'DELETE')
    if cmd == 'trash' and args.action == 'empty':
        if not args.permanently:
            sys.exit('永久清空必须传入 --permanently。')
        return client.call('/api/trash/empty', 'POST', {'confirm': 'DELETE'})
    if cmd == 'trash':
        return client.call('/api/trash')
    if cmd == 'item':
        ids = [q(i) for i in args.ids]
        if args.action == 'reorder':
            return client.call('/api/items/reorder', 'POST', {'itemIds': args.ids})
        if args.action == 'before':
            return client.call(f'/api/items/{ids[0]}/before/{ids[1]}', 'POST', {})
        return client.call(f'/api/items/{ids[0]}/{args.action}', 'POST', {})
    if cmd == 'asset':
        path = '/api/assets/' + q(args.target)
        if args.action == 'add':
            return import_files(client, args.rest, args.copy, item=args.target)
        if args.action == 'move':
            target = args.rest[0] if args.rest and args.rest[0] != 'staged' else None
            return client.call(path, 'PATCH', {'targetItemId': target})
        if args.action == 'rename':
            return client.call(path, 'PATCH', {'name': ' '.join(args.rest)})
        if args.action == 'crop':
            if args.rest not in (['auto'], ['off']):
                sys.exit('用法：lab taste asset crop <素材> auto|off')
            return client.call(path + '/crop', 'POST', {'enabled': args.rest == ['auto']})
        return client.call(f'{path}/{args.action}', 'POST', {})


def main():
    args = parser().parse_args()
    if args.cmd == 'backup':
        result = backup(args.host, args.to.expanduser().resolve())
    else:
        client = Client(args.request_id and str(args.request_id))
        if args.cmd in (None, 'open', 'doctor'):
            client.call('/api/health')
            if args.cmd == 'doctor':
                print('Taste 连接正常。')
            else:
                print(client.base + '/')
                subprocess.run(['open', client.base + '/'])
            return
        result = run(args, client)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
