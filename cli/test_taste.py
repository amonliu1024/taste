"""用真实 Taste 服务验证命令行的上传、去重、重试和源文件处理。需要先在 app/ 执行 pnpm build。"""
import base64
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time
import unittest
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
CLI = Path(__file__).with_name('taste.py')
PNG_A = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
PNG_B = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=')
KEY = '12345678-1234-1234-1234-123456789abc'
os.environ['NO_PROXY'] = os.environ['no_proxy'] = '127.0.0.1'


class Entry(BaseHTTPRequestHandler):
    """代替 Lab 入口：核对个人密钥，去掉 /taste 前缀后转给服务。"""
    def log_message(self, *_):
        pass

    def forward(self):
        hooks = self.server.hooks
        if self.headers.get('Authorization') != 'Bearer test-key' or not self.path.startswith('/taste/'):
            self.send_response(401)
            self.end_headers()
            return
        body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        headers = {k: v for k, v in self.headers.items() if k.lower() in ('content-type', 'idempotency-key')}
        request = urllib.request.Request(self.server.upstream + self.path[6:], body or None, headers, method=self.command)
        try:
            with urllib.request.urlopen(request) as response:
                status, payload = response.status, response.read()
        except urllib.error.HTTPError as error:
            status, payload = error.code, error.read()
        except OSError:
            status, payload = 502, b'{}'
        uploading = self.path == '/taste/api/import/uploads'
        if uploading and hooks.pop('lose', False):
            self.connection.close()
            return
        if uploading and 'change' in hooks:
            hooks.pop('change').write_bytes(PNG_B)
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    do_GET = do_POST = do_PATCH = do_DELETE = forward


class CliTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        env = dict(os.environ, TASTE_HOME=str(self.root / 'runtime'), TASTE_PORT=str(port))
        service = subprocess.Popen(['node', str(ROOT / 'app/dist-node/server/index.js')], env=env,
                                   stdout=subprocess.DEVNULL)
        self.addCleanup(service.wait)
        self.addCleanup(service.terminate)
        entry = ThreadingHTTPServer(('127.0.0.1', 0), Entry)
        entry.upstream, entry.hooks = f'http://127.0.0.1:{port}', {}
        self.hooks = entry.hooks
        Thread(target=entry.serve_forever, daemon=True).start()
        self.addCleanup(entry.server_close)
        self.addCleanup(entry.shutdown)
        self.env = dict(os.environ, LAB_URL=f'http://127.0.0.1:{entry.server_port}', LAB_KEY='test-key')
        for _ in range(100):
            if self.taste('list', check=False).returncode == 0:
                return
            time.sleep(0.05)
        self.fail('Taste 服务未启动')

    def taste(self, *args, check=True):
        result = subprocess.run([sys.executable, str(CLI), *map(str, args)], env=self.env,
                                capture_output=True, text=True, timeout=30)
        if check and result.returncode:
            self.fail(result.stderr)
        return result

    def items(self):
        return json.loads(self.taste('list').stdout)['items']

    def test_import_moves_source_and_rejects_duplicates(self):
        source, kept = self.root / '参考 "图".png', self.root / 'kept.png'
        source.write_bytes(PNG_A)
        kept.write_bytes(PNG_B)
        item = json.loads(self.taste('import', source, '--title', '标题', '--tag', '甲', '--tag', '乙').stdout)['item']
        self.assertEqual((item['title'], item['tags'], item['assets'][0]['name']), ('标题', ['乙', '甲'], source.name))
        self.assertFalse(source.exists())
        self.taste('asset', 'add', item['id'], kept, '--copy')
        self.assertTrue(kept.exists())
        rejected = self.taste('import', kept, check=False)
        self.assertIn('重复文件已存在', rejected.stderr)
        self.assertEqual(len(self.items()), 1)
        self.env['LAB_KEY'] = 'retired'
        self.assertIn('HTTP 401', self.taste('list', check=False).stderr)

    def test_retry_after_lost_response_keeps_changed_source(self):
        source = self.root / 'retry.png'
        source.write_bytes(PNG_A)
        self.hooks['lose'] = True
        self.assertIn('写入结果待核对', self.taste('--request-id', KEY, 'import', source, check=False).stderr)
        self.assertTrue(source.exists())
        self.assertEqual(len(self.items()), 1)
        self.hooks['change'] = source
        self.assertIn('源文件已变化', self.taste('--request-id', KEY, 'import', source, check=False).stderr)
        self.assertEqual(source.read_bytes(), PNG_B)
        source.write_bytes(PNG_A)
        self.taste('--request-id', KEY, 'import', source)
        self.assertFalse(source.exists())
        self.assertEqual(len(self.items()), 1)


if __name__ == '__main__':
    unittest.main()
