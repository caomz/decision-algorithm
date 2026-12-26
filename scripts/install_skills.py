#!/usr/bin/env python3
"""Smart cross-platform installer for the skills in this repository.

One command instead of a wall of ``ln -s``:

    python3 scripts/install_skills.py            # status report, changes nothing
    python3 scripts/install_skills.py --apply    # link ordinary skills into detected platforms
    python3 scripts/install_skills.py --apply --skill get-biji --target claude
    python3 scripts/install_skills.py --apply --with-deps   # also npm install + chromium
    python3 scripts/install_skills.py --uninstall
    python3 scripts/install_skills.py --json     # machine-readable report

Design rules:

* **Fail-closed.** Nothing is overwritten, deleted, or replaced without an explicit
  flag. ``--apply`` only fills in genuinely missing links.
* **Recoverable.** ``--relink`` backs up whatever it displaces: a real directory
  or a plain file is *moved* to ``<name>.backup-<timestamp>``, never deleted.
  Only a dangling link is removed outright, because a link holds no data.
* **Honest.** A skill that lives elsewhere on the machine (another checkout, the
  shared ``~/.agents/skills`` store) is reported as ``upstream``, not silently
  hijacked.
* **Single writer.** zcode, mmx and zcode-mmx-review are release-managed.
  Inspect them before acting on ordinary rows. Never install, relink, back up,
  install dependencies for, or remove them. An exact physical install is
  consistent (matched). Any selected refusal exits 1, including partial
  application. Ordinary JSON conflicts still exit 1. Argument errors exit 2.
  INSTALL_SKILLS_SIM_ROOT requires a physical, absolute directory with a
  regular .install-skills-sim-root sentinel. Isolation failures exit 3.

Managed reasons, in inspection order (first failure wins, source before
target within a check, read_error for an unexpected I/O failure):

* managed_alias (reserved name or path), source_missing, source_link,
  source_not_directory, not_installed, target_link, target_not_directory.
* unsafe_tree (internal link, reparse point or special file), zcode_marker_missing,
  zcode_marker_invalid (including malformed inventory), version_missing,
  version_invalid, version_conflict, installed_newer, installed_older.
* core_missing (including non-regular dependencies), zcode_digest_mismatch,
  legacy_root_invalid, joint_marker_missing, joint_marker_invalid (including
  malformed paths, hashes or missing pins), joint_inactive, joint_release_id,
  joint_digest_mismatch.
* file_set_mismatch, content_mismatch, uninstall_forbidden (even an otherwise
  matching installation is never removed). Ordinary reasons are their six states.

Standard library only; Python 3.9+.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import unicodedata
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import Dict, List, Optional, Sequence

if os.name == "posix":
    import pwd

SIM_ENV = "INSTALL_SKILLS_SIM_ROOT"
SENTINEL = ".install-skills-sim-root"
ISOLATION_EXIT = 3
# In simulation even the repository path must pass containment before resolution.
ROOT = (Path(__file__).absolute() if SIM_ENV in os.environ else Path(__file__).resolve()).parents[1]
SKILLS_DIR = ROOT / "skills"
MANAGED = ("zcode", "mmx", "zcode-mmx-review")
CONSISTENT = "consistent"
REFUSED = "refused"
Z_MARKER = ".zcode-release.json"
JOINT_MARKER = ".gstack-cross-validation-release.json"

# doctorOffline.required, in source order. This is a minimum, never an inventory.
CORE_FILES = (
    "zcode/scripts/review.js", "zcode/scripts/zcode-chat.js",
    "zcode/references/review-v1.schema.json", "zcode/scripts/request-budget.js",
    "zcode/scripts/request-budget-preload.cjs", "zcode/.zcode-release.json",
    "mmx/scripts/mmx-chat.js", "mmx/references/review-v1.schema.json",
    "mmx/profiles/local.json", "mmx/scripts/mmx-native-budget.js",
    "mmx/scripts/fetch-timeout-guard.js", "mmx/scripts/mmx-message-stream.js",
    "zcode-mmx-review/scripts/review-run.js", "zcode-mmx-review/scripts/real-round.js",
    "zcode-mmx-review/scripts/sharded-review.js", "zcode-mmx-review/scripts/shard-coverage.js",
    "zcode-mmx-review/scripts/release-lease.js", "zcode-mmx-review/scripts/goal-check.js",
    "zcode-mmx-review/examples/packet.json", "zcode-mmx-review/examples/packet-v2.json",
    "zcode-mmx-review/tests/fixtures/backends/zcode-fake-wrapper.cjs",
    "zcode-mmx-review/tests/fixtures/backends/mmx-fake-wrapper.cjs",
    "zcode-mmx-review/tests/fixtures/backends/scenarios.json",
    "zcode-mmx-review/tests/fixtures/native/fake-zcode-cli.cjs",
    "zcode-mmx-review/tests/fixtures/native/mmx",
)
Z_REQUIRED = {
    "SKILL.md", "scripts/zcode-chat.js", "scripts/zcode-run.js", "scripts/zcode-batch.js",
    "scripts/request-budget.js", "scripts/request-budget-preload.cjs", "scripts/review.js",
    "references/review-v1.schema.json",
}
MMX_REQUIRED = {
    "mmx/scripts/mmx-chat.js", "mmx/scripts/fetch-timeout-guard.js",
    "mmx/scripts/mmx-native-budget.js", "mmx/scripts/mmx-message-stream.js",
    "mmx/profiles/local.json",
}

# ---------------------------------------------------------------- states ----

LINKED = "linked"                # already points at this repository
UPSTREAM = "upstream"            # points at some other source of truth on this machine
COPY = "copy"                    # a real directory sits there (a manual copy)
DANGLING_LINK = "dangling-link"  # a link whose target is gone (removing it loses nothing)
PLAIN_FILE = "plain-file"        # a real file sits where the link should go
MISSING = "missing"              # nothing there yet

STATE_ORDER = [LINKED, MISSING, UPSTREAM, COPY, DANGLING_LINK, PLAIN_FILE]

STATE_LABEL = {
    LINKED: "已链接到本仓库",
    MISSING: "缺失",
    UPSTREAM: "指向别处（上游正本）",
    COPY: "是实体目录（手工拷贝）",
    DANGLING_LINK: "断链（目标已不存在）",
    PLAIN_FILE: "普通文件（不是链接）",
}


# ------------------------------------------------------------- platforms ----


@dataclass(frozen=True)
class Platform:
    key: str
    label: str
    home: str                      # ~-relative personal skills dir
    project: Optional[str] = None  # ~-relative project-local skills dir


PLATFORMS: Sequence[Platform] = (
    Platform("claude", "Claude Code", "~/.claude/skills", ".claude/skills"),
    Platform("codex", "Codex", "~/.codex/skills", ".codex/skills"),
    Platform("openclaw", "OpenClaw", "~/.openclaw/workspace/skills"),
    Platform("zcode", "ZCode", "~/.zcode/skills"),
    Platform("agents", "共享 skills 仓", "~/.agents/skills"),
    Platform("mcode", "MiniMax Code", "~/.minimax/skills"),
)


def expand(path_like: str) -> Path:
    """Expand ``~`` and environment variables into an absolute path."""
    return _resolve(Path(os.path.expandvars(os.path.expanduser(path_like))))


# ---------------------------------------------------------------- skills ----


@dataclass
class Skill:
    name: str
    path: Path
    requires: List[str] = field(default_factory=list)  # human-readable runtime needs
    alias: bool = False


def discover_skills(wanted: Sequence[str] = ()) -> List[Skill]:
    """Keep registered names even without a directory or SKILL.md."""
    root = _resolve(SKILLS_DIR)
    selected = {name.casefold() for name in wanted}
    found = {name: Skill(name, root / name) for name in MANAGED
             if not selected or name in selected}
    if root.is_dir():
        for entry in sorted(root.iterdir()):
            key = entry.name.casefold()
            if selected and key not in selected:
                continue
            if key in MANAGED:
                if key != entry.name:
                    found[key].alias = True
                continue
            if key in found:
                continue
            source = _resolve(entry)
            if not source.is_dir():
                continue
            alias = _protected(source, ())
            if alias or _resolve(source / "SKILL.md").is_file():
                found[key] = Skill(entry.name, source, alias=alias)
    return [found[key] for key in sorted(found)]


# ------------------------------------------------------------- link layer ----

IS_WINDOWS = os.name == "nt"


def _strip_extended_prefix(raw: str) -> str:
    """Windows reports junctions as ``\\\\?\\C:\\...`` — drop that prefix."""
    if raw.startswith("\\\\?\\UNC\\"):
        return "\\\\" + raw[8:]
    if raw.startswith("\\\\?\\"):
        return raw[4:]
    return raw


class IsolationError(Exception):
    """Invalid simulation boundary. Never turn this into a per-row refusal."""


class Refusal(Exception):
    def __init__(self, reason: str, detail: object = ""):
        super().__init__(reason)
        self.reason = reason
        self.detail = str(detail)


def _kind(path: Path) -> str:
    """Inspect one entry, never following the final component."""
    try:
        info = path.lstat()
    except (FileNotFoundError, NotADirectoryError):
        return "missing"
    if stat.S_ISLNK(info.st_mode) or (IS_WINDOWS and
            info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        return "link"
    if stat.S_ISDIR(info.st_mode):
        return "dir"
    return "file" if stat.S_ISREG(info.st_mode) else "special"


def _fold(path: Path) -> tuple:
    return tuple(part.casefold() for part in path.parts)


def _inside(path: Path, root: Path) -> Path:
    """Walk from the trusted root. Do not call realpath/stat on an unchecked hop.

    Compare individual strings, even on Windows where Path equality folds case.
    Process '..' *after* expanding each link, including dangling destinations.
    """
    if not path.is_absolute():
        path = Path.cwd() / path

    def suffix(absolute: Path) -> tuple:
        if absolute.parts[:len(root.parts)] != root.parts:
            raise IsolationError(f"路径越出模拟根或大小写不符: {absolute}")
        return absolute.parts[len(root.parts):]

    pending = deque(suffix(path))
    current = root
    hops = 0
    while pending:
        part = pending.popleft()
        if part == "..":
            if current == root:
                raise IsolationError(f"路径越出模拟根: {path}")
            current = current.parent
            continue
        candidate = current / part
        if _kind(candidate) != "link":
            current = candidate
            continue
        hops += 1
        if hops > 40:
            raise IsolationError(f"链接循环或过深: {path}")
        raw = os.readlink(str(candidate))
        dest = Path(_strip_extended_prefix(raw) if IS_WINDOWS else raw)
        if dest.is_absolute():
            current = root
            parts = suffix(dest)
        elif dest.anchor:
            raise IsolationError(f"链接目标缺少完整卷路径: {candidate}")
        else:
            parts = dest.parts
        pending.extendleft(reversed(parts))
    return current


def _resolve(path: Path) -> Path:
    if SIM_ENV in os.environ:
        try:
            return _inside(path, Path(os.environ[SIM_ENV]))
        except (OSError, ValueError) as exc:
            raise IsolationError(f"无法核实模拟路径: {path}") from exc
    resolved = os.path.realpath(path)
    return Path(_strip_extended_prefix(resolved) if IS_WINDOWS else resolved)


def _validate_simulation(platforms: Sequence[Platform], project: bool) -> None:
    if SIM_ENV not in os.environ:
        return
    root = Path(os.environ[SIM_ENV])
    if not root.is_absolute() or root == root.parent or ".." in root.parts:
        raise IsolationError("模拟根必须是绝对路径且不能是文件系统根")
    if os.name == "posix":
        account = Path(pwd.getpwuid(os.getuid()).pw_dir)
        if _fold(account)[:len(root.parts)] == _fold(root):
            raise IsolationError("模拟根不能是账户家目录或其祖先")
    # Require a physical boundary. A symlink to a directory with a sentinel
    # must not give its caller authority over that directory.
    for ancestor in (*reversed(root.parents), root):
        if _kind(ancestor) != "dir":
            raise IsolationError(f"模拟根必须为已存在的实体目录: {ancestor}")
    if _kind(root / SENTINEL) != "file":
        raise IsolationError(f"缺少普通哨兵文件 {SENTINEL}")
    if not os.environ.get("HOME"):
        raise IsolationError("模拟模式需要 HOME")
    _resolve(Path.cwd())
    for key, raw in os.environ.items():
        if key in {"HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"} or key.startswith("XDG_"):
            for value in raw.split(os.pathsep) if key.endswith("_DIRS") else [raw]:
                if not value or not Path(value).is_absolute():
                    raise IsolationError(f"{key} 必须是模拟根内的绝对路径")
                _resolve(Path(value))
    _resolve(SKILLS_DIR)
    for platform in platforms:
        expand(platform.home)
        if project and platform.project:
            expand(platform.project)


def _protected(path: Path, roots: Sequence[Path]) -> bool:
    """Deny managed entries and physical aliases, including intermediate ancestors."""
    prefixes = set()
    for root in (SKILLS_DIR, *roots):
        real_root = _resolve(root)
        for name in MANAGED:
            entry = real_root / name
            prefixes.add(_fold(entry))
            prefixes.add(_fold(_resolve(entry)))
    # A second symlink can point back out of a protected tree. The final
    # realpath alone would then conceal the first hop into that tree.
    current = path.absolute()
    boundary = Path(os.environ[SIM_ENV]) if SIM_ENV in os.environ else Path(current.anchor)
    suffix = ()
    while True:
        candidate = _fold(_resolve(current)) + suffix
        if any(candidate[:len(prefix)] == prefix for prefix in prefixes):
            return True
        if current == boundary or current.parent == current:
            break
        suffix = (current.name.casefold(),) + suffix
        current = current.parent
    return False


def guard_write(*paths: Path, roots: Sequence[Path] = ()) -> None:
    """One gate for every mutation, including both ends of a move."""
    for path in paths:
        if _protected(path, roots):
            raise Refusal("managed_alias", path)


def link_target(path: Path) -> Optional[Path]:
    """Resolve a directory link (POSIX symlink or Windows junction).

    Returns ``None`` when *path* is not a link at all.
    """
    if _kind(path) == "link":
        return _resolve(path)
    return None


def _same_path(a: Path, b: Path) -> bool:
    return os.path.normcase(os.path.abspath(str(a))) == os.path.normcase(os.path.abspath(str(b)))


def create_link(link: Path, target: Path, roots: Sequence[Path] = ()) -> str:
    """Create a directory link at *link* pointing at *target*.

    Returns ``"symlink"`` or ``"junction"``. On Windows a junction is used when
    the process lacks ``SeCreateSymbolicLinkPrivilege`` (developer mode off),
    because junctions need no privilege and may cross volumes — so the
    repository stays the single source of truth without a re-login.
    """
    roots = roots or (link.parent,)
    guard_write(link, link.parent, target, roots=roots)
    link.parent.mkdir(parents=True, exist_ok=True)
    try:
        guard_write(link, target, roots=roots)
        link.symlink_to(target, target_is_directory=True)
        return "symlink"
    except OSError as exc:
        if not IS_WINDOWS:
            raise
        symlink_error = exc

    guard_write(link, target, roots=roots)
    proc = subprocess.run(
        ["cmd", "/c", "mklink", "/J", str(link), str(target)],
        capture_output=True, text=True,
    )
    if proc.returncode != 0:
        raise OSError(
            "创建目录链接失败："
            f"symlink → {symlink_error}；"
            f"mklink /J → {proc.stderr.strip() or proc.stdout.strip()}"
        )
    return "junction"


def remove_link(link: Path, roots: Sequence[Path] = ()) -> None:
    """Remove a link (POSIX symlink or Windows junction) without touching its target."""
    guard_write(link, roots=roots or (link.parent,))
    if IS_WINDOWS and not link.is_symlink():
        os.rmdir(str(link))
    else:
        link.unlink()


# ------------------------------------------------------------ inspection ----


@dataclass
class Target:
    platform: Platform
    scope: str          # "personal" | "project"
    path: Path
    exists: bool        # platform dir itself is present


def targets_for(platform: Platform, include_project: bool, explicit: bool) -> List[Target]:
    """Personal dir (always) plus optional project dir.

    A platform is only worth touching if it is already installed on this
    machine — unless the user named it explicitly with ``--target``, in which
    case the directory is created on demand.
    """
    personal = expand(platform.home)
    out = [Target(platform, "personal", personal, personal.is_dir() or explicit)]
    if include_project and platform.project:
        p = expand(platform.project)
        out.append(Target(platform, "project", p, p.is_dir() or explicit))
    return out


def classify(path: Path, repo_skill: Path) -> str:
    """Decide what a path currently is, relative to this repository."""
    target = link_target(path)
    if target is not None:
        if not target.exists():
            return DANGLING_LINK
        if _same_path(target, repo_skill):
            return LINKED
        return UPSTREAM
    if path.exists():
        if path.is_dir():
            return COPY
        return PLAIN_FILE
    return MISSING


# ------------------------------------------------------- managed releases ----


def _tree(directory: Path) -> Dict[str, Path]:
    """Enumerate raw files. Ignore volatile content, never hide a link or device."""
    files = {}
    pending = [(directory, False)]
    while pending:
        parent, ignored = pending.pop()
        for path in sorted(parent.iterdir()):
            name = path.name
            skip = (ignored or name in {".DS_Store", ".git", "__pycache__", "node_modules"}
                    or name.startswith("._") or name.endswith(".pyc"))
            kind = _kind(path)
            if kind == "dir":
                pending.append((path, skip))
            elif kind != "file":
                raise Refusal("unsafe_tree", path)
            elif not skip:
                files[path.relative_to(directory).as_posix()] = path
    return files


def _regular(root: Path, relative: str) -> bool:
    # Check every ancestor. In particular, review must never borrow a wrapper
    # from the repository through a sibling link or a linked scripts directory.
    parts = relative.split("/")
    for part in parts[:-1]:
        root = root / part
        if _kind(root) != "dir":
            return False
    return _kind(root / parts[-1]) == "file"


def _marker(path: Path, reason: str) -> dict:
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs):
            raise ValueError("duplicate key")
        return result

    def invalid(token):
        raise ValueError(token)

    try:
        data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique,
                          parse_constant=invalid)
    except (ValueError, RecursionError) as exc:
        raise Refusal(reason, path) from exc
    if (not isinstance(data, dict) or type(data.get("format")) is not int
            or data["format"] != 1 or not isinstance(data.get("files"), dict)):
        raise Refusal(reason, path)
    return data


def _constant(text: str, key: str) -> str:
    assignments = re.findall(rf"\b{key}\s*=(?!=)", text)
    if not assignments:
        raise Refusal("version_missing", key)
    # Only one literal declaration. Never interpret expressions or JS escapes.
    match = re.search(
        rf"""(?m)(?:^|;)[ \t]*const\s+{key}\s*=\s*(["'])([^"'\\\r\n]*)\1[ \t]*(?:;|$)""",
        text,
    )
    if len(assignments) != 1 or not match:
        raise Refusal("version_invalid", key)
    return match.group(2)


def _version(name: str, files: Dict[str, Path], marker: dict) -> tuple:
    def read(relative: str) -> str:
        if relative not in files:
            raise Refusal("version_missing", relative)
        try:
            return files[relative].read_text(encoding="utf-8")
        except UnicodeError as exc:
            raise Refusal("version_invalid", relative) from exc

    if name == "zcode-mmx-review":
        versions = [_constant(read("scripts/review-run.js"), "ENTRY_VERSION")]
    else:
        front = re.match(r"\A---[ \t]*\n(.*?)^---[ \t]*$", read("SKILL.md"), re.M | re.S)
        fields = re.findall(r"^version:[ \t]*(.*)$", front[1], re.M) if front else []
        if not fields:
            raise Refusal("version_missing", "SKILL.md")
        if len(fields) != 1:
            raise Refusal("version_invalid", "SKILL.md")
        version = fields[0].strip()
        if len(version) >= 2 and version[0] in "\"'" and version[-1] == version[0]:
            version = version[1:-1]
        versions = [version, _constant(read(f"scripts/{name}-chat.js"), "VERSION")]
        if name == "zcode":
            if "version" not in marker:
                raise Refusal("version_missing", Z_MARKER)
            versions.append(marker["version"])
    if any(not isinstance(v, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", v)
           for v in versions):
        raise Refusal("version_invalid", name)
    if len(set(versions)) != 1:
        raise Refusal("version_conflict", name)
    try:
        return tuple(map(int, versions[0].split(".")))
    except ValueError as exc:
        raise Refusal("version_invalid", name) from exc


def _digest(value: object) -> bool:
    return isinstance(value, str) and bool(re.fullmatch("[a-f0-9]{64}", value))


def _validate_pins(root: Path, pins: dict, joint: bool) -> None:
    """Only mmx pins have physical checks in the joint release."""
    prefix = "joint" if joint else "zcode"
    for relative, digest in sorted(pins.items()):
        parts = relative.split("/")
        if (not _digest(digest) or any(part in (".", "..") or
                not re.fullmatch(r"[A-Za-z0-9_.-]+", part) for part in parts)):
            raise Refusal(prefix + "_marker_invalid", relative)
        if joint:
            if len(parts) < 2 or parts[0] not in {"agy", "mmx", "cross-validation"}:
                raise Refusal("joint_marker_invalid", relative)
            if parts[0] != "mmx":
                continue
        if not _regular(root, relative):
            raise Refusal(prefix + "_marker_invalid", relative)
        content = (root / relative).read_bytes()
        if not joint:
            content = content.decode("utf-8", "replace").replace("\r\n", "\n").encode("utf-8")
        if hashlib.sha256(content).hexdigest() != digest:
            raise Refusal(prefix + "_digest_mismatch", relative)


def _check_zcode(directory: Path, marker: dict) -> None:
    pins = marker["files"]
    if not Z_REQUIRED.issubset(pins) or marker.get("review_sha256") != pins["scripts/review.js"]:
        raise Refusal("zcode_marker_invalid", directory / Z_MARKER)
    _validate_pins(directory, pins, joint=False)


def _legacy_root(source: Path) -> str:
    # Treat the literal as data only. Never probe a host path from JavaScript.
    try:
        raw = _constant(source.read_text(encoding="utf-8"), "LEGACY_MANAGED_ROOT")
    except (Refusal, UnicodeError) as exc:
        raise Refusal("legacy_root_invalid", source) from exc
    literal = PurePosixPath(raw)
    if not (literal.is_absolute() or Path(raw).is_absolute()) or ".." in literal.parts or not literal.name:
        raise Refusal("legacy_root_invalid", source)
    return raw.rstrip("/").casefold()


def _check_joint(root: Path, legacy: str) -> None:
    path = root / JOINT_MARKER
    kind = _kind(path)
    if kind == "missing":
        if ((root / "mmx").as_posix().casefold() == legacy or
                all(_resolve(root / item).is_dir() for item in ("agy", "cross-validation"))):
            raise Refusal("joint_marker_missing", path)
        return
    if kind != "file":
        raise Refusal("joint_marker_invalid", path)
    marker = _marker(path, "joint_marker_invalid")
    if marker.get("state") != "active":
        raise Refusal("joint_inactive", path)
    pins = marker["files"]
    required = MMX_REQUIRED.copy()
    if os.environ.get("MMX_GLOBAL_SLOT") == "1":
        required.add("mmx/scripts/mmx-provider-slot.js")
    if not required.issubset(pins) or not _digest(marker.get("release_id")):
        raise Refusal("joint_marker_invalid", path)
    # All valid path segments and digests are ASCII, so this is the same byte
    # serialization as JSON.stringify on the JS wrapper's sorted inventory.
    inventory = json.dumps(pins, sort_keys=True, separators=(",", ":")).encode("ascii")
    if hashlib.sha256(inventory).hexdigest() != marker["release_id"]:
        raise Refusal("joint_release_id", path)
    _validate_pins(root, pins, joint=True)


def check_managed(name: str, source: Path, target: Path, uninstall: bool) -> None:
    """Read-only. Raise one deterministic refusal for the first failed check."""
    for directory, side in ((source, "source"), (target, "target")):
        kind = _kind(directory)
        if kind == "missing":
            raise Refusal("source_missing" if side == "source" else "not_installed", directory)
        if kind != "dir":
            raise Refusal(side + ("_link" if kind == "link" else "_not_directory"), directory)
    if _fold(source) == _fold(target):
        raise Refusal("managed_alias", target)

    trees, markers, versions = [], [], []
    for directory in (source, target):
        files = _tree(directory)
        marker = {}
        if name == "zcode":
            if Z_MARKER not in files:
                raise Refusal("zcode_marker_missing", directory)
            marker = _marker(files[Z_MARKER], "zcode_marker_invalid")
        try:
            versions.append(_version(name, files, marker))
        except Refusal as exc:
            raise Refusal(exc.reason, directory / exc.detail) from exc
        trees.append(files)
        markers.append(marker)
    current, installed = versions
    if current != installed:
        raise Refusal("installed_newer" if installed > current else "installed_older",
                      f"{installed} / {current}")

    for directory in (source, target):
        for relative in CORE_FILES:
            if name == "zcode-mmx-review" or relative.startswith(name + "/"):
                if not _regular(directory.parent, relative):
                    raise Refusal("core_missing", directory.parent / relative)
    if name == "zcode":
        _check_zcode(source, markers[0])
        _check_zcode(target, markers[1])
    elif name == "mmx":
        legacy = _legacy_root(trees[0]["scripts/mmx-chat.js"])
        _check_joint(source.parent, legacy)
        _check_joint(target.parent, legacy)

    expected, actual = trees
    if expected.keys() != actual.keys():
        raise Refusal("file_set_mismatch", min(expected.keys() ^ actual.keys()))
    for relative in sorted(expected):
        if expected[relative].read_bytes() != actual[relative].read_bytes():
            raise Refusal("content_mismatch", relative)
    if uninstall:
        raise Refusal("uninstall_forbidden", target)


@dataclass
class Row:
    skill: str
    platform: str
    scope: str
    path: Path
    state: str
    resolved: str = ""
    action: str = "skip"
    detail: str = ""
    reason: str = ""
    roots: Sequence[Path] = field(default_factory=tuple, repr=False)

    def refuse(self, exc: Refusal) -> Row:
        self.state, self.reason = REFUSED, exc.reason
        self.action, self.detail = "skip", exc.detail
        return self

    def to_dict(self) -> Dict[str, object]:
        return {
            "skill": self.skill,
            "platform": self.platform,
            "scope": self.scope,
            "path": str(self.path),
            "state": self.state,
            "reason": self.reason or self.state,
            "resolved": self.resolved,
            "action": self.action,
            "detail": self.detail,
        }


def plan(skills: Sequence[Skill], platform_keys: Sequence[str], include_project: bool,
         uninstall: bool = False) -> List[Row]:
    rows: List[Row] = []
    targets = [target for platform in PLATFORMS
               if not platform_keys or platform.key in platform_keys
               for target in targets_for(platform, include_project, platform.key in platform_keys)
               if target.exists]
    roots = tuple(target.path for target in targets)
    for target in targets:
        for skill in skills:
            link = target.path / skill.name
            row = Row(skill.name, target.platform.key, target.scope, link, MISSING, roots=roots)
            try:
                if skill.alias or (skill.name.casefold() in MANAGED and skill.name not in MANAGED):
                    raise Refusal("managed_alias", skill.path)
                if skill.name in MANAGED:
                    check_managed(skill.name, skill.path, link, uninstall)
                    row.state, row.reason, row.action = CONSISTENT, "matched", "ok"
                else:
                    guard_write(link, skill.path, roots=roots)
                    row.state = classify(link, skill.path)
                    resolved = link_target(link)
                    row.resolved = str(resolved) if resolved else ""
            except Refusal as exc:
                row.refuse(exc)
            except OSError as exc:
                row.refuse(Refusal("read_error", exc))
            rows.append(row)
    return rows


# --------------------------------------------------------------- actions ----


def backup_path(path: Path) -> Path:
    """Timestamped ``<name>.backup-<stamp>`` sibling for a file or directory."""
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    return path.with_name(f"{path.name}.backup-{stamp}")


def _block_managed(row: Row, repo_skill: Path) -> bool:
    if row.state in (CONSISTENT, REFUSED) or row.skill.casefold() in MANAGED:
        if row.state != REFUSED:
            row.refuse(Refusal("managed_alias", row.path))
        return True
    try:
        guard_write(row.path, repo_skill, roots=row.roots or (row.path.parent,))
    except Refusal as exc:
        row.refuse(exc)
        return True
    return False


def apply_row(row: Row, repo_skill: Path, relink: bool, dry_run: bool) -> Row:
    """Perform (or simulate) the action for one row. Never destroys data."""
    if _block_managed(row, repo_skill):
        return row
    if row.state == LINKED:
        row.action = "noop"
        row.detail = "已指向本仓库"
        return row

    if row.state == MISSING:
        row.action = "create"
        row.detail = f"创建链接 → {repo_skill}"
        if not dry_run:
            kind = create_link(row.path, repo_skill, row.roots)
            row.detail = f"创建{kind} → {repo_skill}"
            new_state = classify(row.path, repo_skill)
            row.state = new_state
            if new_state != LINKED:
                row.detail = f"创建后状态异常：{STATE_LABEL.get(new_state, new_state)}"
        return row

    if row.state in (UPSTREAM, DANGLING_LINK):
        if not relink:
            row.action = "skip"
            row.detail = "需 --relink 才会改指向（默认不动）"
            return row
        old = row.resolved or str(row.path)
        row.action = "relink"
        row.detail = f"改指向本仓库（原：{old}）"
        if not dry_run:
            remove_link(row.path, row.roots)
            create_link(row.path, repo_skill, row.roots)
            row.state = classify(row.path, repo_skill)
        return row

    # COPY / PLAIN_FILE: something real is standing where the link should go —
    # move it aside to a timestamped backup, never delete it.
    if not relink:
        row.action = "skip"
        what = "实体目录" if row.state == COPY else "普通文件"
        row.detail = f"{what}，需 --relink 备份后改链接（默认不动）"
        return row
    backup = backup_path(row.path)
    row.action = "adopt"
    row.detail = f"备份为 {backup.name} 后改链接"
    if not dry_run:
        guard_write(row.path, backup, roots=row.roots or (row.path.parent,))
        shutil.move(str(row.path), str(backup))
        create_link(row.path, repo_skill, row.roots)
        row.state = classify(row.path, repo_skill)
        row.detail += f"；备份在 {backup}"
    return row


def uninstall_row(row: Row, repo_skill: Path, dry_run: bool) -> Row:
    """Remove a link only when it points into this repository."""
    if _block_managed(row, repo_skill):
        return row
    if row.state != LINKED:
        row.action = "skip"
        row.detail = "不指向本仓库，保持不动"
        return row
    row.action = "unlink"
    row.detail = f"移除链接 {row.path}"
    if not dry_run:
        remove_link(row.path, row.roots)
        row.state = MISSING
    return row


# --------------------------------------------------------- dependencies ----


@dataclass
class Dep:
    name: str
    ok: bool
    level: str       # "error" | "warn" | "info"
    detail: str
    fix: str = ""


def _which(cmd: str) -> Optional[str]:
    return None if SIM_ENV in os.environ else shutil.which(cmd)


def _node_version() -> Optional[str]:
    node = _which("node")
    if not node:
        return None
    try:
        out = subprocess.run([node, "-v"], capture_output=True, text=True, timeout=10)
        return out.stdout.strip().lstrip("v")
    except Exception:
        return None


def _python_version() -> Optional[str]:
    return sys.version.split()[0]


def check_dependencies(skills: Sequence[Skill]) -> List[Dep]:
    deps: List[Dep] = []
    names = {s.name for s in skills}

    if "get-biji" in names:
        skill_dir = SKILLS_DIR / "get-biji"
        version = _node_version()
        if version is None:
            deps.append(Dep("Node.js ≥ 18", False, "error", "未安装 node",
                            "brew install node"))
        elif int(version.split(".")[0]) < 18:
            deps.append(Dep("Node.js ≥ 18", False, "error", f"当前 v{version}",
                            "brew install node"))
        else:
            deps.append(Dep("Node.js ≥ 18", True, "info", f"v{version}"))

        if _which("npm"):
            deps.append(Dep("npm", True, "info", "可用"))
        else:
            deps.append(Dep("npm", False, "error", "未安装 npm", "随 Node.js 一同安装"))

        if _resolve(skill_dir / "node_modules" / "playwright").is_dir():
            deps.append(Dep("playwright", True, "info", "已安装"))
        else:
            deps.append(Dep("playwright", False, "warn", "未安装（仅登录时需要）",
                            "python3 scripts/install_skills.py --apply --with-deps"))

        if _which("ffprobe"):
            deps.append(Dep("ffmpeg / ffprobe", True, "info", "可用（--file 转写需要）"))
        else:
            deps.append(Dep("ffmpeg / ffprobe", False, "warn", "未安装（--file 转写需要）",
                            "brew install ffmpeg"))

        if _which("yt-dlp"):
            deps.append(Dep("yt-dlp", True, "info", "可用（可选）"))
        else:
            deps.append(Dep("yt-dlp", False, "info", "未安装（可选，下载其他站点音视频用）",
                            "brew install yt-dlp"))

        key = os.environ.get("GETNOTE_API_KEY")
        cid = os.environ.get("GETNOTE_CLIENT_ID")
        if key and cid:
            deps.append(Dep("GetNote API 凭证", True, "info", "GETNOTE_API_KEY / CLIENT_ID 已设置"))
        else:
            deps.append(Dep("GetNote API 凭证", False, "warn",
                            "未设置（网页端抓取仍可用，官方 API 不可用）",
                            "export GETNOTE_API_KEY=... GETNOTE_CLIENT_ID=..."))

    if "modern-thinking-tools" in names:
        key = os.environ.get("GETNOTE_API_KEY")
        cid = os.environ.get("GETNOTE_CLIENT_ID")
        if key and cid:
            deps.append(Dep("modern-thinking-tools 凭证", True, "info", "已设置"))
        else:
            deps.append(Dep("modern-thinking-tools 凭证", False, "warn",
                            "未设置 GETNOTE_API_KEY / GETNOTE_CLIENT_ID，将进入检索降级模式",
                            "export GETNOTE_API_KEY=... GETNOTE_CLIENT_ID=..."))

    if {"decision-algorithm", "dedao-life-algorithms"} & names:
        version = _python_version()
        deps.append(Dep("Python", True, "info", version or "未知"))

    return deps


def install_dependencies(skills: Sequence[Skill], dry_run: bool,
                         roots: Sequence[Path] = ()) -> List[str]:
    """Run the heavy installs the user explicitly asked for."""
    notes: List[str] = []
    names = {s.name for s in skills}
    if "get-biji" in names:
        skill_dir = SKILLS_DIR / "get-biji"
        if dry_run or SIM_ENV in os.environ:
            notes.append(f"[dry-run] cd {skill_dir} && npm install")
            notes.append(f"[dry-run] cd {skill_dir} && npx playwright install chromium")
            return notes
        notes.append("· npm install（get-biji）")
        guard_write(skill_dir, roots=roots)
        subprocess.run(["npm", "install"], cwd=str(skill_dir), check=False)
        notes.append("· npx playwright install chromium（get-biji）")
        guard_write(skill_dir, roots=roots)
        subprocess.run(
            ["npx", "playwright", "install", "chromium"],
            cwd=str(skill_dir),
            check=False,
        )
    return notes


# --------------------------------------------------------------- output ----


def _display_width(text: str) -> int:
    """Terminal width of a string; CJK characters occupy two columns."""
    return sum(2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1 for ch in text)


def _pad(text: str, width: int) -> str:
    return text + " " * max(0, width - _display_width(text))


def render_table(rows: Sequence[Row]) -> str:
    if not rows:
        return "（没有检测到目标平台；用 --target <platform> 可指定平台并自动建目录）"
    columns = [("平台", 12), ("scope", 9), ("skill", 23), ("状态", 24), ("操作", 13), ("reason", 0)]
    head = " ".join(_pad(title, width) for title, width in columns)
    lines = [head, "-" * _display_width(head)]
    last_platform = None
    for row in rows:
        platform = row.platform if row.platform != last_platform else ""
        last_platform = row.platform
        values = [
            platform,
            row.scope,
            row.skill,
            STATE_LABEL.get(row.state, row.state),
            row.action,
            row.reason or row.state,
        ]
        lines.append(" ".join(_pad(v, w) for v, w in zip(values, [c[1] for c in columns])))
    return "\n".join(lines)


def render_deps(deps: Sequence[Dep]) -> str:
    if not deps:
        return ""
    icon = {"error": "✗", "warn": "!", "info": "·"}
    lines = []
    for dep in deps:
        suffix = f"  → {dep.fix}" if dep.fix and not dep.ok else ""
        lines.append(f"  {icon.get(dep.level, '·')} {dep.name}: {dep.detail}{suffix}")
    return "\n".join(lines)


# ----------------------------------------------------------------- main ----


def main(argv: Optional[Sequence[str]] = None) -> int:
    try:
        return _run(argv)
    except IsolationError as exc:
        print(f"模拟根隔离失败 ({SIM_ENV}): {exc}", file=sys.stderr)
        return ISOLATION_EXIT


def _run(argv: Optional[Sequence[str]]) -> int:
    parser = argparse.ArgumentParser(
        description="安装本仓库的 skills 到各 AI 平台（默认只检查，不改动）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "zcode、mmx、zcode-mmx-review 永远只读（consistent / refused）。\n"
            "任一选中项 refused 返回 1，普通项仍独立执行。JSON 普通冲突返回 1。\n"
            "参数错误返回 2。INSTALL_SKILLS_SIM_ROOT 隔离失败返回 3。\n"
            "示例：\n"
            "  python3 scripts/install_skills.py                     # 看状态\n"
            "  python3 scripts/install_skills.py --apply             # 补普通 skill 缺失链接\n"
            "  python3 scripts/install_skills.py --apply --relink    # 连上游/实体目录一起改指向\n"
            "  python3 scripts/install_skills.py --apply --with-deps # 顺带装 npm 依赖\n"
        ),
    )
    parser.add_argument("--apply", action="store_true", help="执行安装（默认只检查）")
    parser.add_argument("--uninstall", action="store_true", help="移除指向本仓库的链接")
    parser.add_argument("--relink", action="store_true",
                        help="允许改写指向别处的链接 / 实体目录（实体目录会先备份）")
    parser.add_argument("--with-deps", action="store_true", help="顺带安装运行时依赖")
    parser.add_argument("--dry-run", action="store_true", help="只演示，不落盘")
    parser.add_argument("--skill", action="append", default=[], metavar="NAME",
                        help="只处理某个 skill（可重复）")
    parser.add_argument("--target", action="append", default=[], metavar="PLATFORM",
                        help=f"只处理某个平台（可重复）：{', '.join(p.key for p in PLATFORMS)}")
    parser.add_argument("--all-scopes", action="store_true",
                        help="同时处理项目内 .claude/.codex 目录（默认只处理个人目录）")
    parser.add_argument("--list", action="store_true", help="列出普通及只读受管 skill 与平台")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    args = parser.parse_args(argv)

    platforms = [p for p in PLATFORMS if args.list or not args.target or p.key in args.target]
    try:
        _validate_simulation(platforms, args.all_scopes)
    except (OSError, KeyError, ValueError) as exc:
        raise IsolationError(f"无法核实模拟根: {exc}") from exc
    skills = discover_skills(args.skill)
    if args.skill:
        known = {s.name.casefold() for s in skills}
        unknown = {name for name in args.skill if name.casefold() not in known}
        if unknown:
            parser.error(f"未知 skill: {', '.join(sorted(unknown))}")

    if args.list:
        managed = [s.name for s in skills if s.name in MANAGED or s.alias]
        if args.json:
            print(json.dumps({"skills": [s.name for s in skills], "managed": managed,
                              "platforms": [p.key for p in platforms]}, ensure_ascii=False))
            return 0
        print("skills:")
        for skill in skills:
            suffix = " [只读受管]" if skill.name in managed else ""
            print(f"  - {skill.name:<22} {skill.path}{suffix}")
        print("平台:")
        for platform in PLATFORMS:
            mark = "✓" if expand(platform.home).is_dir() else "·"
            print(f"  {mark} {platform.key:<10} {platform.label:<16} {platform.home}")
        return 0

    if not skills:
        print("没有找到任何 skill（skills/*/SKILL.md）", file=sys.stderr)
        return 1

    rows = plan(skills, args.target, args.all_scopes, args.uninstall)
    roots = rows[0].roots if rows else ()
    ordinary = {s.name: s for s in skills if s.name not in MANAGED and not s.alias
                and not _protected(s.path, roots)}
    if SIM_ENV in os.environ and "get-biji" in ordinary:
        # Reject an escaping dependency path before even the first ordinary link.
        _resolve(SKILLS_DIR / "get-biji/node_modules/playwright")
    for row in rows:
        if row.state in (CONSISTENT, REFUSED):
            continue
        repo_skill = ordinary[row.skill].path
        try:
            if args.uninstall:
                uninstall_row(row, repo_skill, args.dry_run)
            elif args.apply:
                apply_row(row, repo_skill, args.relink, args.dry_run)
            elif row.state == LINKED:
                row.action = "ok"
            elif row.state == MISSING:
                row.action = "would-create"
            elif row.state in (UPSTREAM, COPY, DANGLING_LINK, PLAIN_FILE) and not args.relink:
                row.action = "needs-relink"
        except Refusal as exc:
            row.refuse(exc)

    if args.apply and not args.uninstall and args.with_deps and ordinary:
        install_dependencies(list(ordinary.values()), args.dry_run, roots)
    deps = check_dependencies(list(ordinary.values()))
    refused = [r for r in rows if r.state == REFUSED]
    changed = sum(r.action in ("create", "relink", "adopt", "unlink") for r in rows)
    partial = bool(refused and changed and not args.dry_run)

    if args.json:
        conflicted = [r for r in rows
                      if r.state in (UPSTREAM, COPY, DANGLING_LINK, PLAIN_FILE, REFUSED)]
        print(json.dumps({
            "ok": not conflicted,
            "partial": partial,
            "dry_run": args.dry_run,
            "mode": "uninstall" if args.uninstall else ("apply" if args.apply else "check"),
            "root": str(ROOT),
            "skills": [s.name for s in skills],
            "rows": [r.to_dict() for r in rows],
            "conflicts": [r.to_dict() for r in conflicted],
            "dependencies": [
                {"name": d.name, "ok": d.ok, "level": d.level, "detail": d.detail, "fix": d.fix}
                for d in deps
            ],
        }, ensure_ascii=False, indent=2))
        return 0 if not conflicted else 1

    title = {
        "check": "安装状态检查",
        "apply": "执行安装",
        "uninstall": "执行卸载",
    }[("uninstall" if args.uninstall else ("apply" if args.apply else "check"))]
    if args.dry_run:
        title += "（dry-run，不落盘）"

    print(f"\n{title} · {ROOT}")
    print()
    print(render_table(rows))
    if refused:
        summary = f"部分应用，普通项已变更 {changed} 项" if partial else "受管项保持不动"
        print(f"\n{summary}，refused {len(refused)} 项，退出码 1。")

    if deps:
        print()
        print("运行时依赖")
        print(render_deps(deps))
        if any(d.level == "error" and not d.ok for d in deps):
            print("  ⚠️ 有 error 级依赖缺失，先修掉再安装。")

    if not args.apply and not args.uninstall:
        missing = sum(1 for r in rows if r.state == MISSING)
        needs = sum(1 for r in rows if r.state in (UPSTREAM, COPY, DANGLING_LINK, PLAIN_FILE))
        print()
        if missing:
            print(f"下一步：python3 scripts/install_skills.py --apply    # 补上 {missing} 个缺失链接")
        if needs:
            print(f"      python3 scripts/install_skills.py --apply --relink   # 另外 {needs} 处指向别处（会先备份）")
        if not missing and not needs and not refused:
            print("全部就绪，无需操作。")
    print()
    return 1 if refused else 0


if __name__ == "__main__":
    raise SystemExit(main())
