"""Check that the browser regression reports a failed emulator cleanup."""

import os
from pathlib import Path
import subprocess
import tempfile


with tempfile.TemporaryDirectory() as directory:
    fixture_sdk = Path(directory)
    for name in (
        "build-tools/36.0.0/aapt2",
        "build-tools/36.0.0/apksigner",
        "bin/gradle",
        "bin/keytool",
    ):
        stub = fixture_sdk / name
        stub.parent.mkdir(parents=True, exist_ok=True)
        stub.symlink_to("/bin/true")

    adb = fixture_sdk / "platform-tools/adb"
    adb.parent.mkdir()
    adb.write_text("""#!/bin/sh
case "$*" in
    'shell getprop ro.kernel.qemu') echo 1 ;;
    'shell pm path '*) exit 1 ;;
    'shell cmd role get-role-holders '*) echo com.example.original ;;
    'shell cmd role add-role-holder '*com.example.original) exit 1 ;;
    'shell am instrument '*) echo 'PASS: Phone enrollment includes default, nondefault, and disabled browsers' ;;
    'uninstall com.example.nightlochtest.shore') echo 'Failure [synthetic uninstall failure]'; exit 1 ;;
    'uninstall com.nightloch.android.test') echo 'Removed the instrumentation APK' ;;
esac
""")
    adb.chmod(0o755)
    env = dict(os.environ, ANDROID_HOME=directory, PATH=f"{directory}/bin:{os.environ['PATH']}")
    launcher = Path(__file__).resolve().with_name("test-enrollment-browsers")
    result = subprocess.run([launcher], env=env, capture_output=True, text=True, timeout=15)
    assert result.returncode == 1, "Launcher returned success despite synthetic cleanup failures"
    assert "Could not restore the emulator browser role." in result.stderr
    assert "Could not remove com.example.nightlochtest.shore" in result.stderr
    assert "Removed the instrumentation APK" in result.stdout
