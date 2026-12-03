import sqlite3

import pytest

from conftest import upload
from junction.store import Store


def test_only_owner_can_delete_all_versions_and_shared_archives_are_preserved(service, claude_bytes, codex_bytes):
    client, store, auth = service
    first, first_path = upload(client, auth['alice'], claude_bytes, shared=True, source_key='task:one')
    cid = first['context_id']
    second, second_path = upload(client, auth['alice'], codex_bytes, 'codex', context_id=cid)
    other, other_path = upload(client, auth['bob'], claude_bytes, shared=True)
    client.put(first_path + '/grants/bob', headers=auth['alice'], json={'include_raw': True})
    route = f'/v1/contexts/{cid}'
    assert client.delete(route).status_code == 401
    for user in ['bob', 'eve']:
        assert client.delete(route, headers=auth[user]).status_code == 404
    assert client.get(first_path + '/raw', headers=auth['bob']).content == claude_bytes
    assert client.delete(route, headers=auth['alice']).status_code == 204
    assert client.delete(route, headers=auth['alice']).status_code == 404
    for user in auth:
        for path in [route, route + '/revisions', first_path, second_path]:
            assert client.get(path, headers=auth[user]).status_code == 404
        for suffix in ['/messages', '/turns', '/diagnostics', '/records', '/messages/m1/content', '/records/r1/content', '/raw', '/grants']:
            assert client.get(first_path + suffix, headers=auth[user]).status_code == 404
        for query in ['', '?shared_only=true']:
            assert cid not in [item['id'] for item in client.get('/v1/contexts' + query, headers=auth[user]).json()['items']]
    assert client.get(other_path + '/raw', headers=auth['bob']).content == claude_bytes
    assert not store.raw_path(second['source_sha256']).exists()
    with store.connection() as db:
        for table in ['publications', 'grants', 'revision_overviews', 'messages', 'turns', 'diagnostics', 'records']:
            assert db.execute(f'SELECT count(*) FROM {table} WHERE revision_id IN (?,?)', (first['id'], second['id'])).fetchone()[0] == 0
        assert db.execute('SELECT count(*) FROM context_sources WHERE context_id=?', (cid,)).fetchone()[0] == 0
        assert not db.execute('PRAGMA foreign_key_check').fetchall()
    # Sharing the same task later creates a fresh Context, never resurrects a
    # deleted identity or loses another owner's identical archive.
    fresh, _ = upload(client, auth['alice'], claude_bytes, shared=True, source_key='task:one')
    assert fresh['context_id'] not in [cid, other['context_id']]
    assert fresh['number'] == 1 and not fresh['reused']
    assert Store(store.root).check()['ok']


def test_failed_delete_rolls_back_catalog_and_keeps_original_bytes(service, claude_bytes):
    client, store, auth = service
    revision, path = upload(client, auth['alice'], claude_bytes, shared=True)
    with store.connection(write=True) as db:
        db.execute("CREATE TRIGGER reject_delete BEFORE DELETE ON contexts BEGIN SELECT RAISE(ABORT,'fixture'); END")
    with pytest.raises(sqlite3.IntegrityError):
        store.delete_context('alice', revision['context_id'])
    assert client.get(path + '/raw', headers=auth['alice']).content == claude_bytes
    assert client.get(path, headers=auth['bob']).status_code == 200
    assert store.check()['ok']


def test_backup_pins_archives_until_copy_finishes(service, claude_bytes, monkeypatch, tmp_path):
    client, store, auth = service
    revision, _ = upload(client, auth['alice'], claude_bytes, shared=True)
    original = store.verified_raw
    checked = []

    def during_copy(sha):
        with sqlite3.connect(store.db_path, timeout=0) as competing_writer:
            with pytest.raises(sqlite3.OperationalError, match='locked'):
                competing_writer.execute('BEGIN IMMEDIATE')
        checked.append(sha)
        return original(sha)

    monkeypatch.setattr(store, 'verified_raw', during_copy)
    destination = tmp_path / 'backup'
    assert store.backup(destination)['ok']
    assert checked
    store.delete_context('alice', revision['context_id'])
    restored = Store(destination)
    assert restored.read_raw('alice', revision['context_id'], revision['id'])[0] == claude_bytes
