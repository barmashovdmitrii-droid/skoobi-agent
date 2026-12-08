#!/usr/bin/env python3
"""Install and verify the local Skoobi speech recognizer on a supported desktop."""
import argparse
import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
import os
import platform
import shutil
import subprocess
import sys
import wave
import tempfile
from pathlib import Path
from urllib.request import urlopen
from zipfile import ZipFile

HF = "https://huggingface.co/"
RUSSIAN = HF + "istupakov/gigaam-v3-onnx/resolve/322c3b29492673eb7d0b434bfa9dfb8653e34d02/"
MULTI = HF + "istupakov/gigaam-multilingual-ctc-onnx/resolve/458860e1983aef670dd9795fb6af603c82767d5d/"
LID = HF + "polvallverdu/voxlingua107-onnx/resolve/80978d1e54491a9e05d4512e41b54626b87803f2/"
FILES = "https://files.pythonhosted.org/packages/"
ASSETS = [
    ("gigaam.onnx", RUSSIAN + "v3_e2e_ctc.int8.onnx", "2e3fcb7a7b66030336fd10c2fcfb033bd1dc7e1bf238fe5cfd83b1d0cfc9d28e"),
    ("vocab.txt", RUSSIAN + "v3_e2e_ctc_vocab.txt", "142de7570b3de5b3035ce111a89c228e80e6085273731d944093ddf24fa539cd"),
    ("multilingual.onnx", MULTI + "multilingual_ctc.int8.onnx", "e08e27ae5669b39f0c378fae101bbbb9a80505f74f9b66719c309bf5b894a480"),
    ("multilingual_vocab.txt", MULTI + "multilingual_vocab.txt", "4d130287892e1099fedfb3f93c4b4cf8a263151158801680b28977d1be4133f4"),
    ("voxlingua107.onnx", LID + "voxlingua107.onnx", "e2c3c3da39b99e3f9196d15fceef6a65f702320038bbc08813a4f21280255ce8"),
    ("lang_map.json", LID + "lang_map.json", "d593825e7e8ce82c8b50c0810a371a3e69cd0293b52751ddf515f6ee2c592182"),
    ("preprocessor.whl", FILES + "6a/60/2fa469a2ee674c35ab48821a1039762ae7b9d0b88188ac1012e779477f76/onnx_asr-0.12.0-py3-none-any.whl", "5e7ceca454609819ea7833f61e2302e0c8f6ece4f8a78b66c5daba53cb51de4a"),
    ("LICENSE-GigaAM", RUSSIAN + "LICENSE.txt", "f00de6715714c7a63d08639cdbfaa40224eefc407302614bd19f1a8b98c875aa"),
    ("LICENSE-VoxLingua", LID + "LICENSE", "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"),
]
# Only data and the native runtime are extracted. Inference does not start Python.
MEMBERS = {
    "preprocessor.whl": {
        "onnx_asr/preprocessors/data/gigaam_v3.onnx": "gigaam_v3.onnx",
        "onnx_asr-0.12.0.dist-info/licenses/LICENSE": "LICENSE-onnx-asr",
    },

}


def download(folder, spec, members):
    name, url, expected = spec
    dest = folder / name
    digest = hashlib.sha256()
    with urlopen(url, timeout=60) as response, dest.open("xb") as output:
        while chunk := response.read(512 * 1024):
            output.write(chunk)
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError("Invalid SHA-256 for " + name)
    if name in members:
        with ZipFile(dest) as archive:
            for member, target in members[name].items():
                with archive.open(member) as inp, (folder / target).open("xb") as out:
                    shutil.copyfileobj(inp, out)
        dest.unlink()


# Release binaries are separate from the model downloads and carry no user data.
RELEASE = "https://github.com/barmashovdmitrii-droid/skoobi-agent/releases/download/gigaam-v1/"
# asset name, binary SHA-256, official ONNX Runtime wheel, wheel hash, native library and its hash
PLATFORMS = {
    ("Darwin", "arm64"): (
        "macos-arm64", "161ec4c10f2acdd2b52a4abc810c163786496111f0dae9d2b6b5d1578c8eaa79",
        FILES + "6f/a4/480cd367bc135dd9951c89d461cc6af6be9302cd2ce91e231f6cb0e7ee1b/onnxruntime-1.32.0-cp312-cp312-macosx_14_0_arm64.whl",
        "d52510bbbcc880c13b826f7d75cdf33ac5cf0bb864d960000fc29ce73f0cb83e",
        "libonnxruntime.1.32.0.dylib", "libonnxruntime.dylib", "fa585fabbea65b823b9a8f7e27d46aee3989d1be7e36b528203d3a1fd613aae7"),
    ("Linux", "x86_64"): (
        "linux-x64", "e4a8bb551f00d873a4ab95c2c25aee2503ee96241980bb8d5ad5fc840af06266",
        FILES + "a3/81/55845186c20cba59f614991f4065dea148e48eeb9749893768c85ce64327/onnxruntime-1.32.0-cp312-cp312-manylinux_2_28_x86_64.whl",
        "99e1074c4b2197accd5073052a465361be17b89c093b8ffb6e6bd8f986c52df8",
        "libonnxruntime.so.1.32.0", "libonnxruntime.so", "6c1585d1bbf45b0712ea4a21b705c5fcb4ba04ff2e30f1fbf81a49faf658638f"),
    ("Linux", "aarch64"): (
        "linux-arm64", "8c9bfb06513f20b6c2ce30be0ab653c28d6f44fcbcd49e618411c8d7cf994ae0",
        FILES + "4a/8f/1e43fb994513c7c7a9c6965272ef89d963c1bd4080993a6267bf913701d1/onnxruntime-1.32.0-cp312-cp312-manylinux_2_28_aarch64.whl",
        "e36c187006e7a7c8b8d6d57f1a209dd63f52430dca6c282b177718ad6b841054",
        "libonnxruntime.so.1.32.0", "libonnxruntime.so", "49852228a93995158b2a813d4df487d47a1b76b0eaa894507ef49e91b6d7954a"),
    ("Windows", "amd64"): (
        "windows-x64.exe", "68fb6ec9817c18d69c2e656c040f9e99df7fed3818e64fe41e817deac1787a0b",
        FILES + "a9/3e/27039badc39a1b01628b6b40b1ff1bf4a886e6dfb2f311c483606b7c86f7/onnxruntime-1.32.0-cp312-cp312-win_amd64.whl",
        "efe7456952c243a05a53d5b8732953625144642c2f3989094277f6217f0c0c40",
        "onnxruntime.dll", "onnxruntime.dll", "443c0065fcdba17618ddef05050308f4b471893c5c7da0337d6957c9073ad8a7"),
}


def matches(folder, expected):
    if folder.is_symlink() or not folder.is_dir():
        return False
    for name, wanted in expected.items():
        file = folder / name
        if not file.is_file() or file.is_symlink():
            return False
        digest = hashlib.sha256()
        with file.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != wanted:
            return False
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--check", action="store_true", help="verify the installed files")
    actions.add_argument("--supported", action="store_true", help="check CPU and operating system")
    parser.add_argument("--target", type=Path, default=Path.home() / ".local/share/skoobi/voice/gigaam-v1")
    args = parser.parse_args()
    system = platform.system()
    spec = PLATFORMS.get((system, platform.machine().lower()))
    if not spec or (system == "Darwin" and int(platform.mac_ver()[0].split(".")[0]) < 14):
        sys.exit("No prebuilt GigaAM runtime for this platform")
    if system == "Linux":
        libc, version = platform.libc_ver()
        if libc != "glibc" or tuple(map(int, version.split(".")[:2])) < (2, 28):
            sys.exit("The Linux GigaAM runtime requires glibc 2.28 or later")
    if args.supported:
        return
    asset, binary_hash, url, wheel_hash, member, library, library_hash = spec
    program = "skoobi-gigaam.exe" if system == "Windows" else "skoobi-gigaam"
    specs = [*ASSETS, ("THIRD-PARTY-NOTICES.txt", RELEASE + "THIRD-PARTY-NOTICES.txt", "dcf9301eb4126805686d43e71c020f7f3130cb4ae7545598f761f1a854a9f78c"),
             (program, RELEASE + "skoobi-gigaam-" + asset, binary_hash), ("runtime.whl", url, wheel_hash)]
    members = {**MEMBERS, "runtime.whl": {
        "onnxruntime/capi/" + member: library, "onnxruntime/LICENSE": "LICENSE-ort",
        "onnxruntime/ThirdPartyNotices.txt": "NOTICE-ort"}}
    expected = {name: sha for name, _, sha in specs if name not in members}
    expected.update({library: library_hash, "gigaam_v3.onnx": "919c3bc8a434b6e733e5fe5dcd247974d0a7b1f2bc5b6995b6ad55f7225e014d"})
    target = args.target.expanduser().absolute()
    if target.exists() or target.is_symlink() or args.check:
        if not matches(target, expected) or not os.access(target / program, os.X_OK):
            sys.exit("GigaAM installation is missing or incomplete at " + str(target))
        print(target / program)
        return
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".gigaam-", dir=target.parent) as temp:
        root = Path(temp)
        bundle = root / "bundle"
        bundle.mkdir(mode=0o700)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda entry: download(bundle, entry, members), specs))
        (bundle / program).chmod(0o700)
        if not matches(bundle, expected):
            sys.exit("GigaAM file verification failed")
        # Exercise the native inference libraries before activating the directory.
        wav = root / "silence.wav"
        with wave.open(str(wav), "wb") as out:
            out.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
            out.writeframes(bytes(32000))
        received = subprocess.check_output([bundle / program, "--details", "auto", wav], timeout=120)
        if json.loads(received).get("text") != "":
            sys.exit("GigaAM failed the local silence check")
        try:
            bundle.rename(target)
        except OSError:
            if not matches(target, expected):
                raise
    print(target / program)


if __name__ == "__main__":
    main()
