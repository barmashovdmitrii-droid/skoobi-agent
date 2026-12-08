#!/usr/bin/env python3
"""Build the locally signed arm64 APK from the Android SDK, NDK, JDK and Rust."""
import argparse
import os
import json
from native_assets import build_assets, rust_notices
from pathlib import Path
import platform
import shutil
import subprocess
import tempfile
import zipfile

RUST = Path(__file__).resolve().parents[1]
APP = RUST / "android/app/src/main"
TARGET = "aarch64-linux-android"
MIN_SDK = 23
TARGET_SDK = 37


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new .apk file")
    parser.add_argument("--keystore", type=Path, required=True)
    parser.add_argument("--alias", required=True)
    parser.add_argument("--password-file", type=Path, required=True,
                        help="private file containing the keystore and key password")
    args = parser.parse_args()
    output = args.output.resolve()
    if output.exists() or output.suffix != ".apk":
        parser.error("choose a new .apk file")
    output.parent.mkdir(parents=True, exist_ok=True)
    store = args.keystore.resolve(strict=True)
    password = args.password_file.resolve(strict=True)
    if password.stat().st_mode & 0o077:
        parser.error("use a password file readable only by its owner")

    sdk = Path(os.environ["ANDROID_HOME"]).resolve(strict=True)
    ndk = Path(os.environ["ANDROID_NDK_HOME"]).resolve(strict=True)
    jdk = Path(os.environ["JAVA_HOME"]).resolve(strict=True)
    tools = sdk / "build-tools" / os.environ.get("ANDROID_BUILD_TOOLS_VERSION", "37.0.0")
    # Stable SDKs use android-N and newer SDK packages may use android-N.0.
    candidates = [sdk / "platforms" / name / "android.jar"
                  for name in (f"android-{TARGET_SDK}", f"android-{TARGET_SDK}.0")]
    android_jar = next((jar for jar in candidates if jar.is_file()), None)
    if not android_jar:
        parser.error(f"install Android SDK platform {TARGET_SDK}")
    host = {"Darwin": "darwin-x86_64", "Linux": "linux-x86_64"}[platform.system()]
    native_tools = ndk / "toolchains/llvm/prebuilt" / host / "bin"
    cc = native_tools / f"{TARGET}{MIN_SDK}-clang"
    target_dir = Path(os.environ.get("CARGO_TARGET_DIR", RUST / "target")).resolve()
    env = dict(os.environ, PATH=str(jdk / "bin") + os.pathsep + os.environ["PATH"],
               CC_aarch64_linux_android=str(cc),
               AR_aarch64_linux_android=str(native_tools / "llvm-ar"),
               CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=str(cc))
    def run(args, **kwargs):
        return subprocess.run(args, check=True, env=env, **kwargs)
    run(["cargo", "build", "--release", "--locked", "--manifest-path", RUST / "Cargo.toml",
         "--package", "skoobi-android", "--target", TARGET, "--target-dir", target_dir])
    lib = target_dir / TARGET / "release/libskoobi_android.so"
    assets, names = build_assets(target_dir)
    metadata = run(["cargo", "metadata", "--format-version", "1", "--locked", "--offline",
                    "--filter-platform", TARGET, "--manifest-path", RUST / "Cargo.toml"],
                   capture_output=True, text=True)
    for native in (lib, assets / "libonnxruntime.so"):
        segments = run([native_tools / "llvm-readelf", "-lW", native], capture_output=True, text=True)
        loads = [line.split() for line in segments.stdout.splitlines() if line.strip().startswith("LOAD ")]
        if not loads or any(int(fields[-1], 16) < 16384 for fields in loads):
            raise SystemExit("native library must support Android 16 KB pages")

    version = json.loads((RUST.parent / "package.json").read_text())["version"]
    major, minor, patch = map(int, version.split("."))
    if minor >= 1000 or patch >= 1000: raise ValueError("Version does not fit Android versionCode")
    version_code = str(major * 1000000 + minor * 1000 + patch)

    with tempfile.TemporaryDirectory(prefix=".skoobi-apk-", dir=output.parent) as tmp:
        scratch = Path(tmp)
        res = scratch / "res"
        res.mkdir()
        if (APP / "res").exists():
            shutil.copytree(APP / "res", res, dirs_exist_ok=True)
        icon = res / "drawable-nodpi/skoobi.webp"
        icon.parent.mkdir(exist_ok=True)
        shutil.copyfile(RUST.parent / "assets/logo.webp", icon)
        compiled = scratch / "resources.zip"
        unsigned = scratch / "unsigned.apk"
        run([tools / "aapt2", "compile", "--dir", res, "-o", compiled])
        run([tools / "aapt2", "link", "-I", android_jar, "--manifest", APP / "AndroidManifest.xml",
             "--min-sdk-version", str(MIN_SDK), "--target-sdk-version", str(TARGET_SDK),
             "--version-code", version_code, "--version-name", version,
             "-o", unsigned, compiled])
        classes = scratch / "classes"
        classes.mkdir()
        sources = sorted((APP / "java").rglob("*.java"))
        bootclasspath = os.pathsep.join(map(str, (android_jar, tools / "core-lambda-stubs.jar")))
        run([jdk / "bin/javac", "-encoding", "UTF-8", "-source", "8", "-target", "8",
             "-bootclasspath", bootclasspath, "-g:none", "-d", classes, *sources])
        dex = scratch / "dex"
        dex.mkdir()
        run([tools / "d8", "--release", "--min-api", str(MIN_SDK), "--lib", android_jar,
             "--output", dex, *sorted(classes.rglob("*.class"))])
        stripped = scratch / lib.name
        run([native_tools / "llvm-strip", "--strip-unneeded", "-o", stripped, lib])
        with zipfile.ZipFile(unsigned, "a") as apk:
            apk.write(dex / "classes.dex", "classes.dex", zipfile.ZIP_DEFLATED)
            apk.write(stripped, "lib/arm64-v8a/" + lib.name, zipfile.ZIP_STORED)
            apk.write(assets / "libonnxruntime.so", "lib/arm64-v8a/libonnxruntime.so", zipfile.ZIP_STORED)
            for name in names:
                if name != "libonnxruntime.so":
                    apk.write(assets / name, "assets/voice/" + name, zipfile.ZIP_DEFLATED)
            apk.write(RUST.parent / "LICENSE", "assets/LICENSE-Skoobi.txt", zipfile.ZIP_DEFLATED)
            apk.writestr("assets/RUST-NOTICES.txt", rust_notices(json.loads(metadata.stdout)), zipfile.ZIP_DEFLATED)
        aligned = scratch / "aligned.apk"
        signed = scratch / "signed.apk"
        run([tools / "zipalign", "-P", "16", "4", unsigned, aligned])
        run([tools / "apksigner", "sign", "--ks", store, "--ks-key-alias", args.alias,
             "--ks-pass", "file:" + str(password), "--v4-signing-enabled", "false",
             "--out", signed, aligned])
        run([tools / "apksigner", "verify", "--verbose", "--print-certs", signed])
        run([tools / "zipalign", "-c", "-P", "16", "4", signed])
        # Link only a fully verified file; concurrent builds cannot overwrite a published APK.
        os.link(signed, output)
    print(output)


if __name__ == "__main__":
    main()
