"""Fetch the pinned Android runtime and the small assets that ship inside the APK."""
from pathlib import Path
import runpy
import tempfile

ROOT = Path(__file__).resolve().parents[2]
desktop = runpy.run_path(str(ROOT / "scripts/install-gigaam.py"))
ORT = "https://repo.maven.apache.org/maven2/com/microsoft/onnxruntime/onnxruntime-android/1.32.0/onnxruntime-android-1.32.0.aar"
NOTICES = "https://raw.githubusercontent.com/microsoft/onnxruntime/v1.32.0/"
RUNTIME = "libonnxruntime.so"
RUNTIME_SHA = "cdb41e8b7d0e3cb5e000c705e9904979c3b11de6e4614d2e4398e04ae8dcb1bb"

def build_assets(cache):
    target = cache / "android-gigaam-1"
    pieces = [s for s in desktop["ASSETS"] if s[0] in ("vocab.txt", "preprocessor.whl", "LICENSE-GigaAM")]
    pieces += [
        ("runtime.aar", ORT, "8e8dbb412ed4939675a157702f0c1e3621b436a645af7f7244536ac20bfad628"),
        ("LICENSE-ort", NOTICES+"LICENSE", "2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c"),
        ("NOTICE-ort", NOTICES+"ThirdPartyNotices.txt", "d8696258afcf9df7827a5e01d6b6d55ee9b461b4e82020f5f48242deb9cc2270"),
    ]
    members = {**desktop["MEMBERS"], "runtime.aar": {"jni/arm64-v8a/"+RUNTIME: RUNTIME}}
    expected = {name: sha for name, _, sha in pieces if name not in members}
    expected.update({
        RUNTIME: RUNTIME_SHA,
        "gigaam_v3.onnx": "919c3bc8a434b6e733e5fe5dcd247974d0a7b1f2bc5b6995b6ad55f7225e014d",
        "LICENSE-onnx-asr": "9313d2b456239c74d90ae38dc665168ccdd01ca74bef93a79e7ee2e5c579b3b6",
    })
    if not desktop["matches"](target, expected):
        cache.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            stage = Path(tmp) / "voice"
            stage.mkdir()
            for spec in pieces:
                desktop["download"](stage, spec, members)
            if not desktop["matches"](stage, expected):
                raise ValueError("The Android assets failed verification")
            try:
                stage.rename(target)
            except OSError:
                if not desktop["matches"](target, expected):
                    raise
    return target, sorted(expected)

def rust_notices(metadata):
    """Keep third-party attribution in the APK, without build-machine paths."""
    licenses = {}
    headers = []
    for crate in sorted(metadata["packages"], key=lambda c: (c["name"], c["version"])):
        if not crate["source"]:
            continue
        root = Path(crate["manifest_path"]).parent
        files = {p for p in root.iterdir() if p.is_file() and p.name.upper().startswith(
            ("LICENSE", "LICENCE", "COPYING", "NOTICE", "COPYRIGHT", "UNLICENSE"))}
        if crate.get("license_file"):
            files.add(root / crate["license_file"])
        references = []
        for file in sorted(files):
            contents = file.read_text(encoding="utf-8", errors="replace").strip()
            number = licenses.setdefault(contents, len(licenses) + 1)
            references.append(str(number))
        headers.append("{} {} ({})  {}".format(crate["name"], crate["version"],
                       crate.get("license") or "see license file", ", ".join(references)))
    sections = ["Rust dependencies", *headers]
    sections.extend("\n[{}]\n{}".format(number, contents) for contents, number in licenses.items())
    return "\n".join(sections) + "\n"
