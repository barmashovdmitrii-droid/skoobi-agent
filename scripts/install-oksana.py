#!/usr/bin/env python3
"""Install a per-user, offline Russian voice without changing the system Python."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from http.client import IncompleteRead
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

SOURCE = Path(__file__).resolve().parents[1] / "packages/voice-tts/silero"
DEFAULT = Path.home() / ".local/share/skoobi/voice/silero-oksana"
WEIGHTS = "v5_cis_base_nostress.pt"
MODEL_URL = "https://models.silero.ai/models/tts/ru/" + WEIGHTS
MODEL_HASH = "0405777e332906f0644e08a680f7cfdc2137ea864090079c1fdd30a43c1b8761"
# conda-forge never replaces a published build. The same binary was once taken
# from a GitHub release, whose files were later swapped under the same tag.
BOOTSTRAP = "https://conda.anaconda.org/conda-forge/{}/micromamba-2.10.0-0.tar.bz2"
PACKAGE_HASH = {
    "linux-64": "9a97976244929bbae28fb1fae504e74a3e7e6d1932870e3a03321f01b7fbd07b",
    "linux-aarch64": "890bc4906e6ab17f1b393f0da21547f75e000078e573a156316ec925b92a4a4c",
    "osx-64": "17b20c4271d65c030a5c86788f5ca86eb575187209f626edabdb8c6a875c6838",
    "osx-arm64": "acef4eaab19ec2174ad5a449e5aad981ca326270db819502ff096a92fc31caa6",
}
BOOT_HASH = {
    "linux-64": "701f39c06f8e6a670a0e186c8479b9e5c0502a2f0cda6cef65d83bdd2875e8bd",
    "linux-aarch64": "3bb56786e21b9b24024f599fe9185b4a59dc3f9f59937a42311ee583adbbb23c",
    "osx-64": "8421462a1ef1df9f7acd114f9e2a24c1332ce4f4e29f44465b4acb44e2755172",
    "osx-arm64": "c547639f5caf742236641c362746abb4a3505774753ecd08fe341643670c4c01",
}
FILES = ("synthesize", "synthesize.py", "LICENSE-weights.txt")


def platform_tag():
    machine = platform.machine().lower()
    if sys.platform == "darwin":
        return {"arm64": "osx-arm64", "x86_64": "osx-64"}.get(machine)
    if sys.platform.startswith("linux"):
        return {"aarch64": "linux-aarch64", "arm64": "linux-aarch64", "x86_64": "linux-64"}.get(machine)
    return None


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def fetch(url, path, expected):
    request = Request(url, headers={"User-Agent": "Skoobi-voice-installer"})
    for attempt in range(3):
        try:
            with urlopen(request, timeout=120) as source, path.open("wb") as dest:
                shutil.copyfileobj(source, dest, 1024 * 1024)
            break
        except HTTPError as error:
            if error.code not in (408, 429, 500, 502, 503, 504) or attempt == 2:
                raise
        except (URLError, TimeoutError, IncompleteRead, ConnectionError):
            if attempt == 2:
                raise
        time.sleep(2 ** attempt)
    if digest(path) != expected:
        raise ValueError("Checksum mismatch for " + path.name)


def fetch_bootstrap(tag, tool):
    package = tool.with_name(tool.name + ".tar.bz2")
    fetch(BOOTSTRAP.format(tag), package, PACKAGE_HASH[tag])
    with tarfile.open(package, "r:bz2") as archive:
        with archive.extractfile("bin/micromamba") as source, tool.open("wb") as dest:
            shutil.copyfileobj(source, dest, 1024 * 1024)
    if digest(tool) != BOOT_HASH[tag]:
        raise ValueError("Checksum mismatch for " + tool.name)


def identity(tag):
    files = [SOURCE / f for f in FILES] + [SOURCE / "locks" / (tag + ".lock"), SOURCE / "locks/python.txt"]
    return {**{f.name: digest(f) for f in files}, WEIGHTS: MODEL_HASH, "platform": tag}


def ready(target, expected):
    try:
        return (json.loads((target / "installed.json").read_text()) == expected
                and os.access(target / "synthesize", os.X_OK)
                and os.access(target / "venv/bin/python", os.X_OK)
                and any(file.is_file() for file in (target / "venv/lib").glob("python*/encodings/__init__.py"))
                and all(digest(target / name) == expected[name] for name in (*FILES, WEIGHTS)))
    except (OSError, ValueError):
        return False


def selected(env_file):
    if not env_file or not env_file.exists():
        return True
    values = {}
    for line in env_file.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        if sep and key.strip() in ("TTS_PROVIDER", "SILERO_TTS_BIN"):
            value = value.strip()
            if len(value) >= 2 and value[0] in ('"', "'") and value[-1] == value[0]:
                value = value[1:-1]
            if value:
                values[key.strip()] = value
    return values.get("TTS_PROVIDER", "").lower() in ("", "silero") and not values.get("SILERO_TTS_BIN")


def install(target, tag, expected):
    # Keep the real prefix stable. Conda packages may embed it in scripts or dylibs.
    # Link the new generation only after it has generated and decoded real audio.
    generation = Path(tempfile.mkdtemp(prefix="." + target.name + "-pack-", dir=target.parent))
    published = False
    try:
        with tempfile.TemporaryDirectory(prefix=".skoobi-voice-build-", dir=target.parent) as tmp:
            work = Path(tmp)
            tool = work / "micromamba"
            fetch_bootstrap(tag, tool)
            tool.chmod(0o700)
            fetch(MODEL_URL, generation / WEIGHTS, MODEL_HASH)
            for filename in FILES:
                shutil.copyfile(SOURCE / filename, generation / filename)
            (generation / "synthesize").chmod(0o700)
            prefix = generation / "venv"
            env = {k: v for k, v in os.environ.items() if not k.startswith(("MAMBA_", "CONDA_", "PIP_", "PYTHON"))}
            env.update(MAMBA_ROOT_PREFIX=str(work / "mamba"), PYTHONNOUSERSITE="1")
            subprocess.run([str(tool), "create", "--no-rc", "--yes", "--always-copy", "--prefix", str(prefix),
                            "--file", str(SOURCE / "locks" / (tag + ".lock"))], check=True, env=env)
            # PRoot can emulate hard links with symlinks into the package cache.
            # Test the finished runtime with its download cache already gone.
            shutil.rmtree(work / "mamba")
            python = prefix / "bin/python"
            subprocess.run([str(python), "-I", "-m", "pip", "--isolated", "install",
                            "--index-url", "https://pypi.org/simple", "--no-deps", "--no-build-isolation",
                            "--no-cache-dir", "--require-hashes", "-r", str(SOURCE / "locks/python.txt")], check=True, env=env)
            line, wav = work / "sample.txt", work / "sample.wav"
            line.write_text("Привет! Это Скуби.", encoding="utf-8")
            subprocess.run([str(generation / "synthesize"), "--file", str(line), "--output", str(wav)],
                           check=True, env=env, timeout=120)
            import wave
            with wave.open(str(wav)) as audio:
                if audio.getnchannels() != 1 or audio.getframerate() != 48000 or audio.getnframes() < 12000:
                    raise ValueError("Oksana voice self-test failed")
            (generation / "installed.json").write_text(json.dumps(expected, sort_keys=True))
            if not ready(generation, expected):
                raise ValueError("Incomplete Oksana installation")
            link = work / "verified"
            # The temporary link is moved into target.parent before it is followed.
            link.symlink_to(generation.name)
            os.replace(link, target)
            published = True
    finally:
        if not published:
            shutil.rmtree(generation)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", type=Path, default=DEFAULT)
    parser.add_argument("--instance-env", type=Path, help="retain an existing explicit provider or custom voice runtime")
    parser.add_argument("--supported", action="store_true")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if not selected(args.instance_env):
        print("Keeping the configured speech provider.")
        return
    tag = platform_tag()
    if not tag:
        sys.exit("Oksana supports macOS or Linux on x86-64 and ARM64, including Ubuntu on WSL 2.")
    if args.supported:
        return
    if args.instance_env and not shutil.which("ffmpeg"):
        sys.exit("Install FFmpeg for Oksana voice replies or use --without-voice to skip voice setup.")
    target = args.target.expanduser().absolute()
    expected = identity(tag)
    if args.check:
        if not ready(target, expected):
            sys.exit("The local Oksana voice is missing or incomplete.")
        print(target / "synthesize")
        return
    os.umask(0o077)
    target.parent.mkdir(parents=True, exist_ok=True)
    with (target.parent / ("." + target.name + ".install.lock")).open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not ready(target, expected):
            if os.path.lexists(target):
                owned = (target.is_symlink() and target.resolve().parent == target.parent.resolve()
                         and target.resolve().name.startswith("." + target.name + "-pack-")
                         and (target / "installed.json").is_file())
                if not owned and target.is_symlink() and target.resolve().parent == target.parent.resolve():
                    owned = all((target / n).is_file() and digest(target / n) == expected[n]
                                for n in ("synthesize", "synthesize.py", WEIGHTS))
                if not owned:
                    sys.exit("An existing voice directory occupies " + str(target) + ". Choose a separate --target.")
            install(target, tag, expected)
    print(target / "synthesize")


if __name__ == "__main__":
    main()
