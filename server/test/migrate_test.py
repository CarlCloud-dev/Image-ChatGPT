import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('migrate', Path(__file__).parents[1] / 'migrate.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)

class MigrationTests(unittest.TestCase):
    def test_round_trip_and_existing_target_protection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); project = root / 'app'; data = project / 'server/data'
            for name in ['package.json', 'package-lock.json', '.dockerignore', 'config/selectors.json', 'server/server.js', 'electron/main.js', 'server/data/config/accounts.json', 'server/data/browser_profile/Default/Cookies', 'server/data/browser_profile/Default/Cache/skip', 'server/.env']:
                file = project / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_text(name)
            archive = root / 'backup.tgz'; target = root / 'restored'
            m.write_bundle(project, data, archive); m.restore(archive, target)
            self.assertEqual((target / 'server/data/browser_profile/Default/Cookies').read_text(), 'server/data/browser_profile/Default/Cookies')
            self.assertFalse((target / 'server/.env').exists())
            self.assertFalse((target / 'server/data/browser_profile/Default/Cache').exists())
            with self.assertRaises(ValueError): m.restore(archive, target)

    def test_unsafe_entries_never_escape_staging_directory(self):
        for name in ['../escape', '/absolute', 'server/../escape', 'C:/escape']:
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmp:
                archive = Path(tmp) / 'bad.tgz'; target = Path(tmp) / 'target'
                with tarfile.open(archive, 'w:gz') as tar:
                    info = tarfile.TarInfo(name); info.size = 1; tar.addfile(info, io.BytesIO(b'x'))
                with self.assertRaises(ValueError): m.restore(archive, target)
                self.assertFalse(target.exists())

    def test_corrupt_content_fails_before_target_is_created(self):
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / 'bad.tgz'; target = Path(tmp) / 'target'
            with tarfile.open(archive, 'w:gz') as tar:
                for name, raw in [('server/server.js', b'wrong'), ('manifest.json', json.dumps({'version':1,'files':{'server/server.js':{'size':5,'sha256':'invalid'}}}).encode())]:
                    info = tarfile.TarInfo(name); info.size = len(raw); tar.addfile(info, io.BytesIO(raw))
            with self.assertRaises(ValueError): m.restore(archive, target)
            self.assertFalse(target.exists())

if __name__ == '__main__': unittest.main()
