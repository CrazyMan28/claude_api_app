"""Portable signing-policy regressions; actual codesign/dyld checks run on Mac CI."""
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]


def module(name, filename):
    spec = importlib.util.spec_from_file_location(name, ROOT / filename)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


signing = module('forge_signing_test', 'build/macos/sign_engine.py')
artifacts = module('forge_artifacts_test', 'build/macos/verify_artifacts.py')


class HelperSigningTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='forge signing test ')
        self.addCleanup(self.temp.cleanup)
        self.bundle = Path(self.temp.name) / 'Forge Computer Use.app'
        self.exe = self.bundle / 'Contents/MacOS/Forge Computer Use'
        self.python = self.bundle / 'Contents/Frameworks/Python.framework/Versions/3.12/Python'
        for path in (self.exe, self.python):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'\xcf\xfa\xed\xfe' + b'fixture')
        (self.bundle / 'Contents/Info.plist').write_bytes(plistlib.dumps({
            'CFBundleIdentifier': signing.IDENTIFIER, 'CFBundleExecutable': self.exe.name,
        }))
        self.entitlements = {signing.LIBRARY_VALIDATION: True, signing.CALLBACK_MEMORY: True}
        self.runtime = True
        self.foreign_team = False
        self.calls = []

    def run_codesign(self, args, **kwargs):
        self.calls.append(args)
        if '--entitlements' in args and '--display' in args:
            return subprocess.CompletedProcess(args, 0, plistlib.dumps(self.entitlements), b'Executable=fixture\n')
        if '--display' in args:
            flags = '0x10002' if Path(args[-1]) == self.exe and self.runtime else '0x2'
            team = 'PYTHON_ORG_TEAM' if Path(args[-1]) == self.python and self.foreign_team else 'not set'
            return subprocess.CompletedProcess(args, 0, '', f'CodeDirectory v=20500 size=100 flags={flags}(adhoc,runtime)\nSignature=adhoc\nTeamIdentifier={team}\n')
        return subprocess.CompletedProcess(args, 0, '', '')

    def verify(self):
        with patch.object(signing.subprocess, 'run', side_effect=self.run_codesign):
            signing.verify_helper(self.bundle)

    def test_hardened_helper_requires_library_loading_entitlement(self):
        del self.entitlements[signing.LIBRARY_VALIDATION]
        with self.assertRaisesRegex(RuntimeError, 'disable-library-validation'):
            self.verify()

    def test_intel_callbacks_require_unsigned_memory_even_when_jit_is_allowed(self):
        for value in (None, False):
            with self.subTest(unsigned_executable_memory=value):
                self.entitlements = {signing.LIBRARY_VALIDATION: True,
                                     'com.apple.security.cs.allow-jit': True}
                if value is not None:
                    self.entitlements[signing.CALLBACK_MEMORY] = value
                with self.assertRaisesRegex(RuntimeError, 'allow-unsigned-executable-memory'):
                    self.verify()

    def test_helper_entitlement_file_contains_only_required_runtime_exceptions(self):
        policy = plistlib.loads(signing.ENTITLEMENTS.read_bytes())
        self.assertEqual(policy, {signing.LIBRARY_VALIDATION: True, signing.CALLBACK_MEMORY: True})

    def test_python_framework_cannot_retain_foreign_team_signature(self):
        self.foreign_team = True
        with self.assertRaisesRegex(RuntimeError, 'teamless'):
            self.verify()

    def test_signing_policy_preserves_explicit_hardened_runtime(self):
        self.runtime = False
        with self.assertRaisesRegex(RuntimeError, 'hardened runtime'):
            self.verify()

    def test_valid_teamless_helper_policy_passes_and_checks_every_binary(self):
        self.verify()
        verified = [Path(args[-1]) for args in self.calls if '--verify' in args]
        self.assertIn(self.exe, verified)
        self.assertIn(self.python, verified)

    def test_inner_code_is_signed_before_framework_and_outer_entitlements(self):
        link = self.python.parent.parent.parent / 'Python'
        link.symlink_to(self.python.relative_to(link.parent))
        with patch.object(signing.subprocess, 'run', side_effect=self.run_codesign):
            signing.normalize_signatures(self.bundle)
        paths = [Path(args[-1]) for args in self.calls]
        self.assertLess(paths.index(self.python), paths.index(self.python.parents[2]))
        self.assertEqual(paths[-1], self.bundle)
        self.assertNotIn(link, paths)
        self.assertIn('--options', self.calls[-1])
        self.assertIn('runtime', self.calls[-1])
        self.assertIn(str(signing.ENTITLEMENTS), self.calls[-1])
        self.assertFalse(any('--deep' in args for args in self.calls))


class InstalledArchiveTests(unittest.TestCase):
    def test_only_current_version_archives_are_verified_when_old_installers_are_retained(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'package.json').write_text(json.dumps({'version': '1.0.68'}))
            (root / 'dist').mkdir()
            for version in ('1.0.66', '1.0.68'):
                for suffix in ('.dmg', '.zip'):
                    (root / 'dist' / f'Forge-{version}-mac-x64{suffix}').write_text('fixture')
            with patch.object(artifacts, 'ROOT', root):
                paths = artifacts.current_distributions()
            self.assertEqual([path.name for path in paths], ['Forge-1.0.68-mac-x64.dmg', 'Forge-1.0.68-mac-x64.zip'])
            self.assertTrue((root / 'dist/Forge-1.0.66-mac-x64.dmg').exists())

    def test_relocated_probe_executes_callback_without_injected_python_or_dyld_paths(self):
        report = {'ok': True, 'platform': 'darwin', 'tool_count': 96, 'native_callback': True}
        with patch.dict(os.environ, {'DYLD_LIBRARY_PATH': '/external', 'PYTHONHOME': '/external', 'PYTHONPATH': '/external'}):
            with patch.object(artifacts.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, json.dumps(report), '')) as run:
                artifacts.probe_installed_helper(Path('/fresh Applications/Forge.app'))
        env = run.call_args.kwargs['env']
        self.assertFalse(any(name.startswith('DYLD_') for name in env))
        self.assertNotIn('PYTHONHOME', env)
        self.assertNotIn('PYTHONPATH', env)
        self.assertEqual(env['PATH'], '/usr/bin:/bin:/usr/sbin:/sbin')

    def test_relocated_probe_rejects_report_without_native_callback(self):
        report = {'ok': True, 'platform': 'darwin', 'tool_count': 96}
        with patch.object(artifacts.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, json.dumps(report), '')):
            with self.assertRaisesRegex(RuntimeError, 'self-test failed'):
                artifacts.probe_installed_helper(Path('/fresh Applications/Forge.app'))

    def test_real_reported_dlopen_error_stops_distribution_validation(self):
        with patch.object(artifacts.subprocess, 'run', return_value=subprocess.CompletedProcess([], 255, '', 'mapping process and mapped file have different Team IDs')):
            with self.assertRaisesRegex(RuntimeError, '255.*Team IDs'):
                artifacts.probe_installed_helper(Path('/fresh Applications/Forge.app'))

    def test_dmg_unmounted_before_relocated_helper_executes(self):
        events = []
        def run(args, **kwargs):
            events.append(args[1] if args[0].endswith('hdiutil') else 'copy')
            return subprocess.CompletedProcess(args, 0, '', '')
        with patch.object(artifacts.subprocess, 'run', side_effect=run), \
             patch.object(artifacts, 'verify_bundle', side_effect=lambda app: events.append('verify')), \
             patch.object(artifacts, 'verify_manifest'), \
             patch.object(artifacts, 'probe_installed_helper', side_effect=lambda app: events.append('execute')):
            artifacts.verify_distribution(Path('/release/Forge.dmg'))
        self.assertEqual(events, ['attach', 'copy', 'detach', 'verify', 'execute'])

    def test_failed_dmg_copy_still_unmounts_without_executing(self):
        events = []
        def run(args, **kwargs):
            if args[0].endswith('ditto'):
                raise OSError('copy failed')
            events.append(args[1])
            return subprocess.CompletedProcess(args, 0, '', '')
        with patch.object(artifacts.subprocess, 'run', side_effect=run), patch.object(artifacts, 'probe_installed_helper') as probe:
            with self.assertRaisesRegex(OSError, 'copy failed'):
                artifacts.verify_distribution(Path('/release/Forge.dmg'))
            probe.assert_not_called()
        self.assertEqual(events, ['attach', 'detach'])


if __name__ == '__main__':
    unittest.main()
