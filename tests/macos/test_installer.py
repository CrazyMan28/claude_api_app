"""Portable mocked installer checks; these do not claim native Mac validation."""
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('forge_local_install', REPO / 'build/macos/local_install.py')
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


class InstallSafetyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='forge install test ')
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'repo'
        self.root.mkdir()
        self.apps = Path(self.tmp.name) / 'user-applications'
        self.apps.mkdir()
        self.target = self.apps / 'Forge.app'
        self.target.mkdir()
        (self.target / 'version').write_text('old')
        self.source = self.root / 'new.app'
        self.source.mkdir()
        (self.source / 'version').write_text('new')

    def install(self, **kwargs):
        options = dict(check=lambda path: None, running=lambda: False, copy=lambda src, dst: shutil.copytree(src, dst))
        options.update(kwargs)
        return installer.install_app(self.root, self.source, self.apps, **options)

    def assert_old(self):
        self.assertEqual((self.target / 'version').read_text(), 'old')
        self.assertFalse(list(self.apps.glob('.Forge-install-*')))

    def test_running_app_is_not_killed_or_replaced(self):
        with self.assertRaisesRegex(RuntimeError, 'Forge is running'):
            self.install(running=lambda: True)
        self.assert_old()

    def test_orphan_helper_is_detected_without_truncated_process_name_matching(self):
        helper = '/Users/Friend/Applications/Forge.app/Contents/Resources/computer-use-macos/Forge Computer Use.app/Contents/MacOS/Forge Computer Use --serve'
        replies = [subprocess.CompletedProcess([], 1, '', ''), subprocess.CompletedProcess([], 0, helper + '\n', '')]
        with patch.object(installer.subprocess, 'run', side_effect=replies) as run:
            self.assertTrue(installer.forge_running())
        self.assertEqual(run.call_args_list[0].args[0], ['pgrep', '-x', 'Forge'])
        self.assertEqual(run.call_args_list[1].args[0], ['ps', '-axww', '-o', 'command='])
        self.assertEqual(run.call_args_list[1].kwargs['timeout'], 5)

    def test_unrelated_commands_do_not_look_like_the_bundled_helper(self):
        unrelated = '/Users/Friend/Forge projects/scripts/macos-install.sh\n/usr/bin/python3 other.py\n'
        replies = [subprocess.CompletedProcess([], 1, '', ''), subprocess.CompletedProcess([], 0, unrelated, '')]
        with patch.object(installer.subprocess, 'run', side_effect=replies):
            self.assertFalse(installer.forge_running())

    def test_copy_failure_keeps_existing_app(self):
        def copy(src, dst):
            dst.mkdir()
            raise OSError('disk full')
        with self.assertRaisesRegex(OSError, 'disk full'):
            self.install(copy=copy)
        self.assert_old()

    def test_staged_signature_failure_keeps_existing_app(self):
        def check(path):
            if path.name.startswith('.Forge-install-'):
                raise RuntimeError('bad signature')
        with self.assertRaisesRegex(RuntimeError, 'bad signature'):
            self.install(check=check)
        self.assert_old()

    def test_final_verification_failure_rolls_back(self):
        def check(path):
            if path == self.target:
                raise RuntimeError('bad installed signature')
        with self.assertRaisesRegex(RuntimeError, 'bad installed signature'):
            self.install(check=check)
        self.assert_old()

    def test_success_preserves_previous_bundle(self):
        self.install()
        self.assertEqual((self.target / 'version').read_text(), 'new')
        backups = list(self.apps.glob('Forge-previous-*.app'))
        self.assertEqual(len(backups), 1)
        self.assertEqual((backups[0] / 'version').read_text(), 'old')

    def test_symlinked_target_and_generated_path_are_rejected(self):
        shutil.rmtree(self.target)
        self.target.symlink_to(self.source, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, 'symlinked'):
            self.install()
        (self.root / '.tmp').symlink_to(self.apps, target_is_directory=True)
        with self.assertRaisesRegex(RuntimeError, 'symlinked'):
            installer.prepare_build(self.root)
        self.assertEqual((self.source / 'version').read_text(), 'new')

    def release(self):
        (self.root / 'package.json').write_text(json.dumps({'version': '1.0.0'}))
        dist = self.root / 'dist'
        dist.mkdir(exist_ok=True)
        lines = []
        for suffix in ('dmg', 'zip'):
            path = dist / f'Forge-1.0.0-mac-x64.{suffix}'
            path.write_bytes(b'valid download')
            lines.append(f'{installer.sha256(path)}  {path.name}\n')
        (dist / 'Forge-mac-x64-SHA256SUMS.txt').write_text(''.join(lines))
        for directory in ('mac', 'mac-x64'):
            contents = dist / directory / 'Forge.app/Contents'
            contents.mkdir(parents=True)
            (contents / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleShortVersionString': '1.0.0'}))
        return dist

    def test_bad_download_checksum_never_replaces_installed_app(self):
        dist = self.release()
        (dist / 'Forge-1.0.0-mac-x64.dmg').write_text('corrupt')
        with self.assertRaisesRegex(RuntimeError, 'checksum failed'):
            installer.verify_release(self.root)
        self.assert_old()

    def test_same_version_outputs_rejected_and_scoped_rebuild_cleans_only_apps(self):
        dist = self.release()
        (dist / 'Windows.exe').write_text('keep')
        with self.assertRaisesRegex(RuntimeError, 'Multiple Mac app outputs'):
            installer.verify_release(self.root)
        installer.prepare_build(self.root)
        self.assertFalse((dist / 'mac/Forge.app').exists())
        self.assertFalse((dist / 'mac-x64/Forge.app').exists())
        self.assertTrue((dist / 'Windows.exe').exists())
        self.assertTrue((dist / 'Forge-1.0.0-mac-x64.dmg').exists())
        self.assert_old()


class MockedLauncherTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='forge launcher test ')
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.root = self.base / 'repo'
        self.bin = self.base / 'bin'
        self.state = self.base / 'state'
        for path in (self.root, self.bin, self.state):
            path.mkdir()
        self.log = self.state / 'calls'
        for name in ('scripts/macos-install.sh', 'build/macos/local_install.py',
                     'build/macos/build_engine.py', 'build/macos/verify_artifacts.py',
                     'build/macos/sign_engine.py', 'build/macos/helper.entitlements.plist',
                     'resources/computer-use-macos/requirements-macos.txt',
                     'resources/computer-use-macos/requirements-macos.lock'):
            dst = self.root / name
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / name, dst)
        # Keep the fixture independent of any Homebrew Node installed on a Mac CI host.
        script = self.root / 'scripts/macos-install.sh'
        script.write_text(script.read_text().replace('/usr/local/opt/node@22', str(self.base / 'unused-node')))
        for name in ('electron-builder.yml', 'resources/computer-use-macos/server_macos.py', 'resources/computer-use/PLAYWRIGHT-NOTICE.txt'):
            path = self.root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('fixture')
        package = {'version': '1.0.0', 'dependencies': {'test-dep': '1.0.0'}}
        (self.root / 'package.json').write_text(json.dumps(package))
        (self.root / 'package-lock.json').write_text(json.dumps({'packages': {'': package, 'node_modules/test-dep': {'version': '1.0.0'}}}))
        self.dep = self.root / 'node_modules/test-dep/package.json'
        self.dep.parent.mkdir(parents=True)
        self.dep.write_text('{"version":"1.0.0"}')
        self.ready = self.state / 'node-ready'
        self.ready.touch()
        self.command('uname', 'if [ "$1" = -s ]; then echo "${FORGE_MOCK_OS:-Darwin}"; else echo x86_64; fi')
        self.command('sw_vers', 'echo 14.7')
        self.command('sysctl', 'echo "${FORGE_MOCK_TRANSLATED:-0}"')
        self.command('xcode-select', 'exit 0')
        self.command('xcrun', 'exit 0')
        self.command('node', f'if [ "$1" = --version ]; then echo v22.20.0; else test -f {shlex.quote(str(self.ready))}; fi')
        self.command('brew', f'echo "brew $*" >> {shlex.quote(str(self.log))}\ntouch {shlex.quote(str(self.ready))}')
        npm = f'''if [ "$1" = --version ]; then echo 10.0.0; exit 0; fi
echo "npm $*" >> {shlex.quote(str(self.log))}
if [ "$1" = ci ]; then mkdir -p {shlex.quote(str(self.dep.parent))}; echo '{{"version":"1.0.0"}}' > {shlex.quote(str(self.dep))}; fi
if [ "$*" = 'run dist:mac' ]; then python3 --version >> {shlex.quote(str(self.log))}; exit 23; fi'''
        self.command('npm', npm)
        self.command('python3.12', f'''if [ "$1" = -I ] && [ "$2" = -c ]; then exit 0; fi
if [ "$1" = --version ]; then echo 'Python 3.12.10'; exit 0; fi
exec {shlex.quote(sys.executable)} "$@"''')
        self.command('python3', 'if [ "$1" = --version ]; then echo "Python 3.14"; fi\nexit 1')
        self.command('open', f'echo "open $*" >> {shlex.quote(str(self.log))}')

    def command(self, name, body):
        path = self.bin / name
        path.write_text('#!/bin/bash\n' + body + '\n')
        path.chmod(0o755)

    def run_launcher(self, *args, **extra):
        env = {**os.environ, 'PATH': f'{self.bin}{os.pathsep}{os.defpath}', 'PYTHONDONTWRITEBYTECODE': '1', **extra}
        return subprocess.run(['bash', str(self.root / 'scripts/macos-install.sh'), *args], cwd=self.base, env=env, capture_output=True, text=True, timeout=30)

    def snapshot(self):
        return {str(path.relative_to(self.root)): path.read_bytes() for path in self.root.rglob('*') if path.is_file()}

    def test_diagnosis_only_is_read_only_and_accepts_source_without_git(self):
        before = self.snapshot()
        result = self.run_launcher('--doctor')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(before, self.snapshot())
        self.assertFalse(self.log.exists())

    def test_fix_uses_existing_brew_and_repairs_dependencies_without_build_or_install(self):
        self.ready.unlink()
        self.dep.unlink()
        result = self.run_launcher('--doctor', '--fix')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.log.read_text().splitlines(), ['brew install node@22', 'npm ci'])
        self.assertTrue(self.dep.exists())
        self.assertFalse((self.root / '.tmp').exists())

    def test_newer_default_python_is_not_used_and_failed_build_does_not_open_or_install(self):
        result = self.run_launcher('--build-only', '--fix')
        self.assertEqual(result.returncode, 23, result.stdout + result.stderr)
        self.assertIn('Python 3.12.10', self.log.read_text())
        self.assertNotIn('Python 3.14', self.log.read_text())
        self.assertNotIn('open ', self.log.read_text())

    def test_rejects_linux_and_rosetta_without_repairs(self):
        for extra, message in [({'FORGE_MOCK_OS': 'Linux'}, 'requires macOS'), ({'FORGE_MOCK_TRANSLATED': '1'}, 'Rosetta')]:
            with self.subTest(extra=extra):
                result = self.run_launcher('--doctor', '--fix', **extra)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(message, result.stderr)
        self.assertFalse(self.log.exists())

    def test_symlinked_cache_refused_before_dependency_repair(self):
        (self.root / '.tmp').symlink_to(self.state, target_is_directory=True)
        result = self.run_launcher('--doctor', '--fix')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('symlinked', result.stderr)
        self.assertFalse(self.log.exists())


if __name__ == '__main__':
    unittest.main()
