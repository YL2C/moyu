from contextlib import closing
from base64 import b64encode
import gzip
from hashlib import sha256
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
from threading import Thread
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

SOURCE = Path(__file__).resolve().parents[1] / 'server' / 'cloud-backup.py'
SPEC = importlib.util.spec_from_file_location('cloud_backup', SOURCE)
backup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backup)
TOKEN = 'test-token-that-is-definitely-long-enough'
ORIGIN = 'https://yl2c.github.io'


class BackupTest(unittest.TestCase):
    def test_vault_keeps_two_devices_provenance_snapshots_separate(self):
        with tempfile.TemporaryDirectory() as directory:
            db_path = Path(directory) / 'vault.sqlite3'
            with backup.init_server(db_path, '127.0.0.1', 0, TOKEN, {ORIGIN}):
                with closing(backup.connect(db_path)) as db:
                    def write(route, body):
                        with db:
                            status, result = backup.vault_write(db, route, body)
                        self.assertEqual(status, 200, result)
                        return result

                    def packed_bytes(label):
                        # Stand-ins for opaque encryption output. The Node vault test sends real ciphertext.
                        value = sha256(label.encode()).digest()
                        return sha256(value).hexdigest(), b64encode(value).decode('ascii')

                    envelope = dict(version=1, rev='rev', keyId='key', salt=b64encode(bytes(16)).decode('ascii'),
                                    wrapped=b64encode(bytes(60)).decode('ascii'))
                    write('vault/key', dict(expected=None, envelope=envelope))
                    expected = {}
                    for device, provenance in [('phone', 'A+B'), ('tablet', 'A+C')]:
                        record = packed_bytes('shared-memory:' + provenance)
                        manifest = packed_bytes('manifest:' + device)
                        self.assertEqual(write('vault/objects', dict(objects=[list(record), list(manifest)]))['ack'],
                                         [record[0], manifest[0]])
                        snapshot = dict(id='snapshot-' + device, device=device, manifest=manifest[0], parent=None,
                                        objects=[record[0]], keyRev=envelope['rev'])
                        self.assertEqual(write('vault/commit', snapshot), write('vault/commit', snapshot))
                        expected[device] = (record, manifest)

                    self.assertEqual({item['device']: item['manifest'] for item in backup.vault_read(db, 'vault', {})['snapshots']},
                                     {device: manifest[0] for device, (_, manifest) in expected.items()})
                    for record, manifest in expected.values():
                        for key, encoded in [record, manifest]:
                            self.assertEqual(backup.vault_read(db, 'vault/object', {'id': [key]}),
                                             {'ciphertext': encoded})

    def test_http_replay_soft_delete_and_snapshot(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            db_path = root / 'stories.sqlite3'
            with backup.init_server(db_path, '127.0.0.1', 0, TOKEN, {ORIGIN}) as server:
                worker = Thread(target=server.serve_forever, daemon=True)
                worker.start()
                base = 'http://127.0.0.1:' + str(server.server_port) + backup.PREFIX

                def call(path, data=None, token=TOKEN, origin=ORIGIN):
                    headers = {'Origin': origin, 'Authorization': 'Bearer ' + token}
                    body = json.dumps(data).encode() if data is not None else None
                    with urlopen(Request(base + path, data=body, headers=headers), timeout=5) as response:
                        self.assertEqual(response.headers['Access-Control-Allow-Origin'], ORIGIN)
                        return json.load(response)

                def upload(records):
                    return call('records', {'device': 'phone', 'records': records})

                try:
                    with self.assertRaises(HTTPError) as denied:
                        call('stories', token='bad')
                    self.assertEqual(denied.exception.code, 401)
                    with self.assertRaises(HTTPError) as denied:
                        call('stories', origin='https://example.invalid')
                    self.assertEqual(denied.exception.code, 403)

                    story = {'store': 'stories', 'id': 's1', 'seq': 1, 'deleted': False,
                             'value': {'id': 's1', 'title': '原版', 'headId': 'n1'}}
                    node = {'store': 'nodes', 'id': 'n1', 'seq': 2, 'deleted': False,
                            'value': {'id': 'n1', 'storyId': 's1', 'text': 'before edit'}}
                    thread_key = 'deeptalk.v1.thread'
                    turn_key = 'deeptalk.v1.turn.chat1'
                    thread = dict(store='chat', id=thread_key, seq=9, deleted=False,
                                  value=dict(id=thread_key, data=['chat1']))
                    chat = dict(store='chat', id=turn_key, seq=10, deleted=False,
                                value=dict(id=turn_key, data=dict(id='chat1', text='日常聊天', replies=[])))
                    self.assertEqual(upload([story, node, thread, chat]), {'ack': [1, 2, 9, 10]})
                    self.assertEqual(upload([story, node, chat]), {'ack': [1, 2, 10]})
                    self.assertEqual(call('chat/backups')['backups'][0]['turns'], 1)
                    self.assertEqual(dict(call('chat/archive?device=phone')['entries'])[turn_key]['text'], '日常聊天')
                    self.assertEqual(len(call('stories')['stories']), 1)
                    snapshot = backup.snapshot(db_path, root / 'snapshots', 2)
                    self.assertTrue(snapshot.is_file())

                    revised = dict(node, seq=3, value=dict(node['value'], text='after edit'))
                    tombstone = {'store': 'stories', 'id': 's1', 'seq': 4, 'deleted': True}
                    upload([revised, tombstone])
                    upload([node, story])
                    self.assertTrue(call('stories')['stories'][0]['deleted'])
                    recovered = call('story?device=phone&id=s1')
                    self.assertEqual(recovered['story']['title'], '原版')
                    self.assertEqual([node['text'] for node in recovered['nodes']], ['after edit'])

                    offline_delete = {'store': 'stories', 'id': 's2', 'seq': 5, 'deleted': True,
                                      'value': {'id': 's2', 'title': '从未联网上传过'}}
                    upload([offline_delete])
                    self.assertEqual(call('story?device=phone&id=s2')['story']['title'], '从未联网上传过')

                    copy = root / 'restored.sqlite3'
                    copy.write_bytes(gzip.decompress(snapshot.read_bytes()))
                    with closing(sqlite3.connect(copy)) as db:
                        archived = backup.read_story(db, 'phone', 's1')
                        self.assertEqual(dict(backup.read_chat(db, 'phone')['entries'])[turn_key]['text'], '日常聊天')
                    self.assertEqual(archived['nodes'][0]['text'], 'before edit')
                    backup.snapshot(db_path, root / 'snapshots', 2)
                    backup.snapshot(db_path, root / 'snapshots', 2)
                    self.assertEqual(len(list((root / 'snapshots').glob('*.gz'))), 2)
                finally:
                    server.shutdown()
                    worker.join(timeout=5)


if __name__ == '__main__':
    unittest.main()
