"""read_source.py --verify 与 validate_package.py 的来源校验：LF 归一化契约。

清单描述的是上传的 LF 文件；SHA-256 与字节数针对 LF 归一化后的内容，不等价于
磁盘文件的原始字节哈希。正反用例都在临时目录的包副本上构造：真实包的课程原文与
来源清单不被改动，也不重新生成。
"""
from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

PACKAGE = Path(__file__).resolve().parents[1]
SOURCE = PACKAGE / "sources" / "course-notes.md"
MANIFEST = json.loads((PACKAGE / "sources" / "source-manifest.json").read_text(encoding="utf-8"))


def run(script: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(script), *args], text=True, capture_output=True,
        check=False, timeout=30,
    )


@pytest.fixture(scope="module")
def lf_source() -> bytes:
    """清单描述的 LF 原文，由磁盘文件归一化得到，并先断言与清单一致。"""
    canonical = SOURCE.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(canonical).hexdigest() == MANIFEST["sha256"]
    assert len(canonical) == MANIFEST["bytes"]
    return canonical


@pytest.fixture
def package_copy(tmp_path: Path) -> Path:
    dest = tmp_path / "lead-acquisition-coach"
    shutil.copytree(PACKAGE, dest, ignore=shutil.ignore_patterns("__pycache__"))
    return dest


def changed(original: bytes, old: bytes, new: bytes) -> bytes:
    assert original.count(old) == 1, "只在全文唯一的一行上改动"
    return original.replace(old, new, 1)


def unique_body_line(original: bytes) -> bytes:
    """选一条足够长、全文只出现一次的正文行，避免改到重复行或空行。"""
    for line in original.split(b"\n")[6000:]:
        if len(line) > 40 and original.count(line) == 1:
            assert not line.endswith(b"\r")
            return line
    raise AssertionError("找不到合适的正文行")


def body_character_changed(original: bytes) -> bytes:
    """改一个正文字符（按字符而非字节，保持 UTF-8 合法）：LF 归一化无法抹平的差异。"""
    line = unique_body_line(original).decode("utf-8")
    replacement = ("X" + line[1:]).encode("utf-8")
    return changed(original, line.encode("utf-8"), replacement)


def standalone_cr_inserted(original: bytes) -> bytes:
    """在行内插入一个独立 CR（后面不是 LF）：它不是 CRLF，归一化不会去掉。"""
    line = unique_body_line(original).decode("utf-8")
    replacement = (line[:1] + "\r" + line[1:]).encode("utf-8")
    return changed(original, line.encode("utf-8"), replacement)


# (名称, 变换, 是否应当通过)
CASES = [
    ("lf-original", lambda data: data, True),
    ("crlf-equivalent", lambda data: data.replace(b"\n", b"\r\n"), True),
    ("body-character-changed", body_character_changed, False),
    ("standalone-cr-inserted", standalone_cr_inserted, False),
]


@pytest.mark.parametrize(("name", "transform", "passes"), CASES, ids=[c[0] for c in CASES])
def test_verify_and_validator_agree(package_copy: Path, lf_source: bytes, name: str,
                                     transform, passes: bool) -> None:
    content = transform(lf_source)
    if name == "crlf-equivalent":
        assert len(content) == len(lf_source) + lf_source.count(b"\n"), "CRLF 版本多出每行一个 CR"
    (package_copy / "sources" / "course-notes.md").write_bytes(content)

    verify = run(package_copy / "scripts" / "read_source.py", "--verify")
    validate = run(package_copy / "scripts" / "validate_package.py")

    if passes:
        assert verify.returncode == 0, verify.stdout + verify.stderr
        assert "核对通过" in verify.stdout
        assert validate.returncode == 0, validate.stdout + validate.stderr
        assert "RESULT: structural/source checks passed" in validate.stdout
        assert "FAIL:" not in validate.stdout
    else:
        assert verify.returncode == 1, verify.stdout + verify.stderr
        assert "核对失败" in verify.stdout
        assert validate.returncode == 1, validate.stdout + validate.stderr
        assert "FAIL: Source hash, bytes or lines changed" in validate.stdout


def test_verify_reports_the_lf_normalized_digest(package_copy: Path, lf_source: bytes) -> None:
    """--verify 输出的 SHA-256 与字节数针对 LF 归一化内容，等于清单，而不是磁盘原始字节。"""
    crlf = lf_source.replace(b"\n", b"\r\n")
    assert hashlib.sha256(crlf).hexdigest() != MANIFEST["sha256"]
    assert len(crlf) == len(lf_source) + lf_source.count(b"\n")
    (package_copy / "sources" / "course-notes.md").write_bytes(crlf)
    verify = run(package_copy / "scripts" / "read_source.py", "--verify")
    assert verify.returncode == 0, verify.stdout + verify.stderr
    assert f"SHA-256: {MANIFEST['sha256']}" in verify.stdout
    assert f"字节数: {MANIFEST['bytes']}" in verify.stdout
    assert "LF 归一化" in verify.stdout, "输出须说明口径"
    assert str(len(crlf)) not in verify.stdout


def test_contract_stated_for_the_real_checkout(lf_source: bytes) -> None:
    """真实检出：清单摘要等于 LF 归一化内容；磁盘为 CRLF 时与原始字节哈希不同。"""
    raw = SOURCE.read_bytes()
    assert raw.replace(b"\r\n", b"\n") == lf_source
    if raw == lf_source:
        assert hashlib.sha256(raw).hexdigest() == MANIFEST["sha256"]
    else:
        assert hashlib.sha256(raw).hexdigest() != MANIFEST["sha256"]
        assert len(raw) != MANIFEST["bytes"]
