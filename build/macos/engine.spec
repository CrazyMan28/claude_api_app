# PyInstaller one-directory .app. A stable bundle identity makes macOS permission
# prompts attributable to Forge Computer Use instead of a system Python install.
from pathlib import Path
import importlib.metadata
import json
import sys
from PyInstaller.utils.hooks import collect_submodules, copy_metadata

root = Path(SPECPATH).resolve().parents[1]
native = root / 'resources' / 'computer-use-macos'
portable = root / 'resources' / 'computer-use'
hidden = []
for module in ('objc', 'Foundation', 'AppKit', 'Quartz', 'ApplicationServices',
               'Vision', 'ScreenCaptureKit', 'CoreMedia'):
    hidden += collect_submodules(module)
hidden += ['uvicorn.logging', 'uvicorn.loops.asyncio', 'uvicorn.protocols.http.h11_impl',
           'uvicorn.protocols.websockets.websockets_impl', 'uvicorn.lifespan.on',
           *[path.stem for path in sorted(native.glob('*.py')) if path.stem != 'server_macos']]
datas = []
datas.append((str(portable / 'PLAYWRIGHT-NOTICE.txt'), 'licenses/playwright'))
# Preserve dependency metadata and bundled licence notices, including native wheels.
for distribution in importlib.metadata.distributions():
    datas += copy_metadata(distribution.metadata['Name'])
python_license = Path(sys.base_prefix) / 'lib' / 'python3.12' / 'LICENSE.txt'
if python_license.exists():
    datas.append((str(python_license), 'licenses/python'))
a = Analysis(
    [str(native / 'server_macos.py')],
    pathex=[str(native), str(portable), str(root / 'resources' / 'forge-engine')],
    binaries=[], datas=datas, hiddenimports=hidden,
    hookspath=[], hooksconfig={}, runtime_hooks=[],
    excludes=['evdev', 'dbus_fast', 'pywayland', 'win32api', 'win32com',
              'uiautomation', 'faster_whisper', 'yt_dlp', 'torch'],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(pyz, a.scripts, [], exclude_binaries=True, name='Forge Computer Use',
          debug=False, bootloader_ignore_signals=False, strip=False, upx=False,
          # PyInstaller enables hardened runtime for any explicit identity,
          # including '-'. Its ad-hoc Python modules need this helper-only policy.
          console=False, target_arch='x86_64', codesign_identity='-',
          entitlements_file=str(root / 'build/macos/helper.entitlements.plist'))
coll = COLLECT(exe, a.binaries, a.datas, strip=False, upx=False, name='Forge Computer Use')
app = BUNDLE(
    coll, name='Forge Computer Use.app', bundle_identifier='com.crazyman28.forge.computeruse',
    info_plist={
        'CFBundleName': 'Forge Computer Use',
        'CFBundleDisplayName': 'Forge Computer Use',
        'CFBundleVersion': json.loads((root / 'package.json').read_text())['version'],
        'CFBundleShortVersionString': json.loads((root / 'package.json').read_text())['version'],
        'LSMinimumSystemVersion': '13.0',
        'LSUIElement': True,
        'NSHighResolutionCapable': True,
        'NSAppleEventsUsageDescription': 'Forge controls applications you approve to carry out your tasks.',
        'NSScreenCaptureUsageDescription': 'Forge captures your screen when you enable computer use.',
    },
)
