"""Tests for the repository-level skill installer.

The installer is fail-closed, so the tests that matter most are the ones that
prove it never destroys an existing file, directory, or link without an
explicit opt-in flag.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "install_skills.py"
SPEC = importlib.util.spec_from_file_location("install_skills", SCRIPT_PATH)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
# dataclasses resolves annotations through sys.modules, so register before exec.
sys.modules[SPEC.name] = MODULE
SPEC.loader.exec_module(MODULE)

NAMES = ("zcode", "mmx", "zcode-mmx-review")
MODES = (
    (), ("--relink", "--dry-run"), ("--apply", "--relink", "--dry-run"),
    ("--apply", "--dry-run"), ("--uninstall", "--dry-run"),
    ("--apply",), ("--apply", "--relink"), ("--uninstall",),
)
SOURCE = SCRIPT_PATH.parents[1] / "skills"
VARIABLES = ("HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME",
             "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME")


def digest(data):
    return hashlib.sha256(data).hexdigest()


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    root = tmp_path.resolve()
    home = root / "home"
    for key in list(os.environ):
        if key.startswith("XDG_") or key == "MMX_GLOBAL_SLOT":
            monkeypatch.delenv(key)
    for key in VARIABLES:
        path = home if key in ("HOME", "USERPROFILE") else root / key.lower()
        path.mkdir(exist_ok=True)
        monkeypatch.setenv(key, str(path))
    cwd = root / "cwd"
    cwd.mkdir()
    monkeypatch.chdir(cwd)
    (root / MODULE.SENTINEL).touch()
    monkeypatch.setenv(MODULE.SIM_ENV, str(root))
    skills = root / "repo" / "skills"
    skills.mkdir(parents=True)
    platforms = tuple(MODULE.Platform(name, name, str(home / ("." + name) / "skills"))
                      for name in ("claude", "codex"))
    monkeypatch.setattr(MODULE, "SKILLS_DIR", skills)
    monkeypatch.setattr(MODULE, "PLATFORMS", platforms)
    assert MODULE.SKILLS_DIR == skills and MODULE.PLATFORMS == platforms
    assert all(Path(p.home).is_relative_to(root) for p in MODULE.PLATFORMS)
    script = root / "repo" / "scripts" / SCRIPT_PATH.name
    script.parent.mkdir()
    shutil.copyfile(SCRIPT_PATH, script)
    assert digest(script.read_bytes()) == digest(SCRIPT_PATH.read_bytes())
    return root


def cli(root, *args, overrides=None, cwd=None):
    script = root / "repo" / "scripts" / SCRIPT_PATH.name
    assert digest(script.read_bytes()) == digest(SCRIPT_PATH.read_bytes())
    env = {key: os.environ[key] for key in VARIABLES}
    env.update({MODULE.SIM_ENV: str(root), "PYTHONDONTWRITEBYTECODE": "1",
                "PYTHONUTF8": "1"})
    for key in ("SystemRoot", "COMSPEC"):
        if key in os.environ:
            env[key] = os.environ[key]
    env.update(overrides or {})
    return subprocess.run([sys.executable, "-B", str(script), *args], cwd=cwd or root / "cwd",
                          env=env, capture_output=True, text=True, encoding="utf-8", timeout=30)


def snapshot(root):
    result = {}
    pending = [root]
    while pending:
        item = pending.pop()
        info = item.lstat()
        data = None
        if stat.S_ISLNK(info.st_mode):
            data = os.readlink(item)
        elif stat.S_ISDIR(info.st_mode):
            pending.extend(item.iterdir())
        elif stat.S_ISREG(info.st_mode):
            data = digest(item.read_bytes())
        result[item.relative_to(root).as_posix()] = (
            stat.S_IFMT(info.st_mode), stat.S_IMODE(info.st_mode), info.st_size,
            info.st_mtime_ns, data,
        )
    return result


def is_link(path: Path) -> bool:
    """True for any directory link — POSIX symlink or Windows junction."""
    return MODULE.link_target(path) is not None


def make_row(path: Path, repo_skill: Path, state: str) -> MODULE.Row:
    target = MODULE.link_target(path)
    return MODULE.Row(
        skill=repo_skill.name,
        platform="claude",
        scope="personal",
        path=path,
        state=state,
        resolved=str(target) if target else "",
    )


def test_classify_recognises_every_state(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()

    assert MODULE.classify(tmp_path / "nothing", repo) == MODULE.MISSING

    linked = tmp_path / "linked"
    MODULE.create_link(linked, repo)
    assert MODULE.classify(linked, repo) == MODULE.LINKED

    other = tmp_path / "other"
    other.mkdir()
    upstream = tmp_path / "upstream"
    MODULE.create_link(upstream, other)
    assert MODULE.classify(upstream, repo) == MODULE.UPSTREAM

    copy = tmp_path / "copy"
    copy.mkdir()
    assert MODULE.classify(copy, repo) == MODULE.COPY

    # A link whose target has since been removed is dangling — a pointer with
    # nothing behind it, distinct from a plain file.
    gone = tmp_path / "gone"
    gone.mkdir()
    dangling = tmp_path / "dangling"
    MODULE.create_link(dangling, gone)
    gone.rename(tmp_path / "moved")
    assert MODULE.classify(dangling, repo) == MODULE.DANGLING_LINK

    plain = tmp_path / "plain.txt"
    plain.write_text("x", encoding="utf-8")
    assert MODULE.classify(plain, repo) == MODULE.PLAIN_FILE


def test_apply_creates_link_for_missing_and_is_idempotent(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    (repo / "SKILL.md").write_text("x", encoding="utf-8")
    link = tmp_path / "skills" / "repo-skill"

    row = make_row(link, repo, MODULE.MISSING)
    MODULE.apply_row(row, repo, relink=False, dry_run=False)

    assert is_link(link)
    assert link.resolve() == repo.resolve()
    assert row.action == "create"
    assert MODULE.classify(link, repo) == MODULE.LINKED

    again = make_row(link, repo, MODULE.LINKED)
    MODULE.apply_row(again, repo, relink=False, dry_run=False)
    assert again.action == "noop"
    assert link.resolve() == repo.resolve()


def test_apply_refuses_to_touch_upstream_without_relink(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    other = tmp_path / "other"
    other.mkdir()
    (other / "keep.txt").write_text("keep", encoding="utf-8")
    link = tmp_path / "skills" / "repo-skill"
    link.parent.mkdir(parents=True)
    MODULE.create_link(link, other)

    row = make_row(link, repo, MODULE.UPSTREAM)
    MODULE.apply_row(row, repo, relink=False, dry_run=False)

    assert row.action == "skip"
    assert link.resolve() == other.resolve()
    assert (other / "keep.txt").read_text(encoding="utf-8") == "keep"


def test_apply_relink_repoints_upstream_at_repository(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    other = tmp_path / "other"
    other.mkdir()
    link = tmp_path / "skills" / "repo-skill"
    link.parent.mkdir(parents=True)
    MODULE.create_link(link, other)

    row = make_row(link, repo, MODULE.UPSTREAM)
    MODULE.apply_row(row, repo, relink=True, dry_run=False)

    assert row.action == "relink"
    assert link.resolve() == repo.resolve()
    # The upstream directory itself is untouched — only the link moved.
    assert other.is_dir()


def test_apply_relink_backs_up_real_directory_before_linking(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    copy = tmp_path / "skills" / "repo-skill"
    copy.mkdir(parents=True)
    (copy / "important.txt").write_text("do not lose me", encoding="utf-8")

    row = make_row(copy, repo, MODULE.COPY)
    MODULE.apply_row(row, repo, relink=True, dry_run=False)

    assert row.action == "adopt"
    assert is_link(copy)
    assert copy.resolve() == repo.resolve()

    backups = list(copy.parent.glob("repo-skill.backup-*"))
    assert len(backups) == 1
    assert (backups[0] / "important.txt").read_text(encoding="utf-8") == "do not lose me"


def test_apply_refuses_to_touch_plain_file_without_relink(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    plain = tmp_path / "skills" / "repo-skill"
    plain.parent.mkdir(parents=True)
    plain.write_text("keep", encoding="utf-8")

    row = make_row(plain, repo, MODULE.PLAIN_FILE)
    MODULE.apply_row(row, repo, relink=False, dry_run=False)

    assert row.action == "skip"
    assert plain.is_file()
    assert plain.read_text(encoding="utf-8") == "keep"
    assert not is_link(plain)
    assert not list(plain.parent.glob("repo-skill.backup-*"))


def test_apply_relink_backs_up_plain_file_before_linking(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    (repo / "SKILL.md").write_text("x", encoding="utf-8")
    plain = tmp_path / "skills" / "repo-skill"
    plain.parent.mkdir(parents=True)
    plain.write_text("do not lose me", encoding="utf-8")

    row = make_row(plain, repo, MODULE.PLAIN_FILE)
    MODULE.apply_row(row, repo, relink=True, dry_run=False)

    assert row.action == "adopt"
    assert is_link(plain)
    assert plain.resolve() == repo.resolve()

    backups = list(plain.parent.glob("repo-skill.backup-*"))
    assert len(backups) == 1
    assert backups[0].is_file()
    assert backups[0].read_text(encoding="utf-8") == "do not lose me"


def test_apply_relink_removes_dangling_link_without_backup(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    (repo / "SKILL.md").write_text("x", encoding="utf-8")
    gone = tmp_path / "gone"
    gone.mkdir()
    dangling = tmp_path / "skills" / "repo-skill"
    dangling.parent.mkdir(parents=True)
    MODULE.create_link(dangling, gone)
    gone.rename(tmp_path / "moved")
    assert MODULE.classify(dangling, repo) == MODULE.DANGLING_LINK

    row = make_row(dangling, repo, MODULE.DANGLING_LINK)
    MODULE.apply_row(row, repo, relink=True, dry_run=False)

    assert row.action == "relink"
    assert is_link(dangling)
    assert dangling.resolve() == repo.resolve()
    # A link holds no data: relinking it leaves no *.backup-* behind.
    assert not list(dangling.parent.glob("repo-skill.backup-*"))


def test_plain_file_relink_dry_run_changes_nothing(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    plain = tmp_path / "skills" / "repo-skill"
    plain.parent.mkdir(parents=True)
    plain.write_text("keep", encoding="utf-8")

    row = make_row(plain, repo, MODULE.PLAIN_FILE)
    MODULE.apply_row(row, repo, relink=True, dry_run=True)

    assert row.action == "adopt"
    assert plain.is_file()
    assert plain.read_text(encoding="utf-8") == "keep"
    assert not is_link(plain)
    assert not list(plain.parent.glob("repo-skill.backup-*"))


def test_dry_run_changes_nothing(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    link = tmp_path / "skills" / "repo-skill"

    row = make_row(link, repo, MODULE.MISSING)
    MODULE.apply_row(row, repo, relink=False, dry_run=True)

    assert row.action == "create"
    assert not link.exists()
    assert not is_link(link)


def test_uninstall_only_removes_links_into_this_repository(tmp_path) -> None:
    repo = tmp_path / "repo-skill"
    repo.mkdir()
    other = tmp_path / "other"
    other.mkdir()

    ours = tmp_path / "ours"
    MODULE.create_link(ours, repo)
    theirs = tmp_path / "theirs"
    MODULE.create_link(theirs, other)

    our_row = make_row(ours, repo, MODULE.LINKED)
    MODULE.uninstall_row(our_row, repo, dry_run=False)
    assert our_row.action == "unlink"
    assert not is_link(ours)

    their_row = make_row(theirs, repo, MODULE.UPSTREAM)
    MODULE.uninstall_row(their_row, repo, dry_run=False)
    assert their_row.action == "skip"
    assert is_link(theirs)
    assert other.is_dir()


def test_discover_skills_only_picks_directories_with_skill_md(tmp_path, monkeypatch) -> None:
    skills_dir = tmp_path / "skills"
    good = skills_dir / "good"
    good.mkdir(parents=True)
    (good / "SKILL.md").write_text("x", encoding="utf-8")
    (skills_dir / "empty").mkdir()
    (skills_dir / "loose.md").write_text("x", encoding="utf-8")

    monkeypatch.setattr(MODULE, "SKILLS_DIR", skills_dir)
    found = MODULE.discover_skills()

    assert [s.name for s in found] == sorted(["good", *NAMES])


def test_unknown_skill_name_is_rejected(tmp_path, monkeypatch) -> None:
    skills_dir = tmp_path / "skills"
    good = skills_dir / "good"
    good.mkdir(parents=True)
    (good / "SKILL.md").write_text("x", encoding="utf-8")
    monkeypatch.setattr(MODULE, "SKILLS_DIR", skills_dir)

    with pytest.raises(SystemExit):
        MODULE.main(["--apply", "--skill", "does-not-exist"])


def test_padding_accounts_for_wide_characters() -> None:
    assert MODULE._display_width("缺失") == 4
    assert MODULE._display_width("abc") == 3
    assert len(MODULE._pad("缺失", 10)) == 8  # 4 columns + 6 spaces


def test_fresh_machine_platform_is_only_touched_when_explicit(tmp_path, monkeypatch) -> None:
    """A platform whose skills dir does not exist is skipped unless named.

    On a brand-new machine no platform directory exists yet, so an implicit
    run must not fabricate directories for platforms the user may not even use.
    """
    home = tmp_path / "home"
    (home / ".claude" / "skills").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    # Windows resolves "~" through USERPROFILE first, POSIX through HOME.
    monkeypatch.setenv("USERPROFILE", str(home))

    claude = MODULE.Platform("claude", "Claude Code", "~/.claude/skills")
    codex = MODULE.Platform("codex", "Codex", "~/.codex/skills")

    # claude exists on this machine; codex does not.
    assert MODULE.targets_for(claude, False, explicit=False)[0].exists is True
    assert MODULE.targets_for(codex, False, explicit=False)[0].exists is False

    # Naming it explicitly opts in, and the directory gets created on apply.
    assert MODULE.targets_for(codex, False, explicit=True)[0].exists is True

    repo = tmp_path / "repo-skill"
    repo.mkdir()
    link = home / ".codex" / "skills" / "repo-skill"
    row = make_row(link, repo, MODULE.MISSING)
    MODULE.apply_row(row, repo, relink=False, dry_run=False)
    assert is_link(link)
    assert link.resolve() == repo.resolve()


# Synthetic releases are generated inside each test. No release tool is run.
def put(path, data=b"data\n"):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data.encode() if isinstance(data, str) else data)


def put_json(path, obj):
    put(path, json.dumps(obj, indent=2) + "\n")


def pin_zcode(directory, version="1.2.3"):
    pins = {p.relative_to(directory).as_posix(): digest(p.read_bytes().replace(b"\r\n", b"\n"))
            for p in directory.rglob("*") if p.is_file() and p.name != ".zcode-release.json"}
    put_json(directory / ".zcode-release.json", {
        "format": 1, "files": pins, "version": version, "review_sha256": pins["scripts/review.js"],
    })


def set_version(directory, version, legacy):
    name = directory.name
    if name == "zcode-mmx-review":
        put(directory / "scripts/review-run.js", f'const ENTRY_VERSION = "{version}";\n')
        return
    put(directory / "SKILL.md", f"---\nname: {name}\nversion: {version}\n---\n")
    js = f'const VERSION = "{version}";\n'
    if name == "mmx":
        js += f'const LEGACY_MANAGED_ROOT = "{legacy.as_posix()}";\n'
    put(directory / f"scripts/{name}-chat.js", js)
    if name == "zcode":
        pin_zcode(directory, version)


def inventory_id(pins):
    return digest(json.dumps(dict(sorted(pins.items())), separators=(",", ":")).encode())


def joint(root):
    for name in ("agy", "cross-validation"):
        (root / name).mkdir(exist_ok=True)
    pins = {p.relative_to(root).as_posix(): digest(p.read_bytes())
            for p in (root / "mmx").rglob("*") if p.suffix in {".js", ".json", ".md", ".py", ".yaml"}}
    # The JS reader validates these groups' syntax and inventory only.
    pins.update({"agy/example.js": "1" * 64, "cross-validation/example.py": "2" * 64})
    data = {"format": 1, "state": "active", "files": pins, "release_id": inventory_id(pins)}
    put_json(root / MODULE.JOINT_MARKER, data)
    return data


def fixture(root, *, real=False, legacy=None):
    source = root / "repo/skills"
    target = root / "home/.claude/skills"
    if real:
        for name in NAMES:
            shutil.copytree(SOURCE / name, source / name, symlinks=True)
    else:
        for relative in MODULE.CORE_FILES:
            put(source / relative)
        for relative in ("scripts/zcode-run.js", "scripts/zcode-batch.js"):
            put(source / "zcode" / relative)
        put(source / "mmx/tests/extra.cjs")
        for name in NAMES:
            set_version(source / name, "1.2.3", legacy or root / "legacy/mmx")
    for name in NAMES:
        shutil.copytree(source / name, target / name, symlinks=True)
    return source, target


def inspect(name, *, uninstall=False):
    rows = MODULE.plan(MODULE.discover_skills([name]), ["claude"], False, uninstall)
    assert len(rows) == 1
    return rows[0]


def expect(name, reason, *, uninstall=False):
    row = inspect(name, uninstall=uninstall)
    state = "consistent" if reason == "matched" else "refused"
    assert (row.state, row.reason) == (state, reason), row


def test_core_contract_matches_doctor_and_imports():
    js = (SOURCE / "zcode-mmx-review/scripts/review-run.js").read_text(encoding="utf-8")
    doctor = js.split("function doctorOffline(", 1)[1]
    literals = doctor.split("const required = [", 1)[1].split("];", 1)[0]
    required = re.findall(r'"([^"]+)"', literals)
    assert len(required) == len(set(required)) == 25
    assert tuple(required) == MODULE.CORE_FILES
    imports = re.findall(r'require\("\.\./\.\./([^"]+)"\)', "\n".join(js.splitlines()[12:16]))
    assert len(imports) == 4
    assert set(imports).issubset(required)


@pytest.mark.parametrize("args", MODES, ids=lambda args: " ".join(args) or "check")
def test_real_copies_and_repo_links_never_change(isolated, args):
    source, target = fixture(isolated, real=True)
    other = isolated / "home/.codex/skills"
    other.mkdir(parents=True)
    for name in NAMES:
        (other / name).symlink_to(source / name, target_is_directory=True)
        assert (other / name).resolve().is_relative_to(isolated / "repo")
    before = snapshot(isolated)
    proc = cli(isolated, "--json", *args)
    assert snapshot(isolated) == before
    assert proc.returncode == 1, proc.stderr
    report = json.loads(proc.stdout)
    assert not report["ok"] and not report["partial"]
    assert len(report["rows"]) == 6
    for row in report["rows"]:
        if row["platform"] == "codex":
            expected = ("refused", "target_link")
        elif "--uninstall" in args:
            expected = ("refused", "uninstall_forbidden")
        else:
            expected = ("consistent", "matched")
        assert (row["state"], row["reason"]) == expected, row
    assert target.is_dir()


@pytest.mark.parametrize("name", NAMES)
@pytest.mark.parametrize("case", [
    "matched", "source_missing", "source_link", "source_not_directory", "not_installed",
    "target_not_directory", "repo_link", "other_link", "dangling", "unsafe_tree",
    "version_missing", "version_invalid", "version_duplicate", "installed_newer",
    "installed_older", "core_missing", "file_set_mismatch", "content_mismatch",
    "uninstall_forbidden",
])
def test_managed_reasons(isolated, name, case):
    source, target = fixture(isolated)
    src, dest = source / name, target / name
    wrapper = ("scripts/review-run.js" if name == "zcode-mmx-review"
               else f"scripts/{name}-chat.js")
    reason = case
    if case.startswith("source_"):
        src.rename(isolated / "saved-source")
        if case == "source_link":
            src.symlink_to(isolated / "saved-source", target_is_directory=True)
        elif case == "source_not_directory":
            put(src)
    elif case in {"not_installed", "target_not_directory", "repo_link", "other_link", "dangling"}:
        saved = isolated / "saved-install"
        dest.rename(saved)
        if case == "target_not_directory":
            put(dest)
        elif case != "not_installed":
            to = {"repo_link": src, "other_link": saved, "dangling": source / "absent"}[case]
            dest.symlink_to(to, target_is_directory=True)
            reason = "target_link"
    elif case == "unsafe_tree":
        (dest / "nested-link").symlink_to(src / wrapper)
    elif case == "version_missing":
        put(dest / wrapper, "// no declaration\n")
    elif case == "version_duplicate":
        put(dest / wrapper, (dest / wrapper).read_bytes() * 2)
        reason = "version_invalid"
    elif case in {"installed_newer", "installed_older", "version_invalid"}:
        version = {"installed_newer": "1.10.0", "installed_older": "1.1.99",
                   "version_invalid": "1.2.3-rc1"}[case]
        set_version(dest, version, isolated / "legacy/mmx")
    elif case == "core_missing":
        relative = {"mmx": "scripts/mmx-native-budget.js", "zcode": "scripts/request-budget.js",
                    "zcode-mmx-review": "scripts/real-round.js"}[name]
        (dest / relative).rename(isolated / "saved-core")
    elif case == "file_set_mismatch":
        put(src / "scripts/future-wp2.js")
    elif case == "content_mismatch":
        put(src / "extra.cjs", b"raw\r\n")
        put(dest / "extra.cjs", b"raw\n")
    before = snapshot(isolated)
    expect(name, reason, uninstall=case == "uninstall_forbidden")
    assert snapshot(isolated) == before


@pytest.mark.parametrize("name", ("zcode", "mmx"))
@pytest.mark.parametrize("side", ("source", "target"))
def test_conflicting_versions(isolated, name, side):
    source, target = fixture(isolated)
    directory = source if side == "source" else target
    put(directory / name / "SKILL.md", "---\nversion: 1.2.4\n---\n")
    expect(name, "version_conflict")


@pytest.mark.parametrize("side", ("source", "target"))
@pytest.mark.parametrize("name", NAMES)
def test_ignored_content_and_empty_directories(isolated, side, name):
    source, target = fixture(isolated)
    directory = (source if side == "source" else target) / name
    for path in (".DS_Store", "._x", "a/.git/config", "__pycache__/data", "node_modules/p/x",
                 "temp.pyc"):
        put(directory / path)
    (directory / "empty").mkdir()
    expect(name, "matched")


@pytest.mark.parametrize("side", ("source", "target"))
@pytest.mark.parametrize("linked", (False, True))
def test_review_cannot_borrow_sibling_modules(isolated, side, linked):
    source, target = fixture(isolated)
    here, other = (source, target) if side == "source" else (target, source)
    scripts = here / "mmx/scripts"
    scripts.rename(isolated / "saved-scripts")
    if linked:
        scripts.symlink_to(other / "mmx/scripts", target_is_directory=True)
    expect("zcode-mmx-review", "core_missing")
    expect("zcode", "matched")


@pytest.mark.parametrize("case,reason", [
    ("missing", "zcode_marker_missing"), ("invalid", "zcode_marker_invalid"),
    ("duplicate", "zcode_marker_invalid"), ("review", "zcode_marker_invalid"),
    ("format", "zcode_marker_invalid"), ("required", "zcode_marker_invalid"),
    ("path", "zcode_marker_invalid"), ("changed", "zcode_digest_mismatch"),
    ("version", "version_missing"), ("crlf", "content_mismatch"),
])
def test_zcode_marker(isolated, case, reason):
    _, target = fixture(isolated)
    path = target / "zcode/.zcode-release.json"
    data = json.loads(path.read_bytes())
    if case == "missing":
        path.rename(isolated / "saved-marker")
    elif case == "invalid":
        put(path, "{")
    elif case == "duplicate":
        put(path, '{"format": 1,' + path.read_text(encoding="utf-8")[1:])
    elif case in {"changed", "crlf"}:
        put(target / "zcode/scripts/review.js", b"data\r\n" if case == "crlf" else b"changed")
    else:
        if case == "format":
            data["format"] = True
        elif case == "review":
            data["review_sha256"] = "0" * 64
        elif case == "required":
            data["files"].pop("SKILL.md")
        elif case == "version":
            data.pop("version")
        elif case == "path":
            data["files"]["../mmx/SKILL.md"] = "0" * 64
        put_json(path, data)
    expect("zcode", reason)


@pytest.mark.parametrize("case,reason", [
    ("valid", "matched"), ("missing", "joint_marker_missing"), ("inactive", "joint_inactive"),
    ("id", "joint_release_id"), ("format", "joint_marker_invalid"),
    ("required", "joint_marker_invalid"), ("slot", "joint_marker_invalid"),
    ("foreign", "joint_marker_invalid"), ("path", "joint_marker_invalid"),
    ("digest", "joint_marker_invalid"), ("registered", "joint_digest_mismatch"),
    ("unregistered", "content_mismatch"), ("link", "joint_marker_invalid"),
    ("no_layout", "joint_inactive"),
])
def test_joint_release(isolated, monkeypatch, case, reason):
    source, target = fixture(isolated)
    path = target / MODULE.JOINT_MARKER
    data = joint(target)
    pins = data["files"]
    if case == "missing":
        path.rename(isolated / "saved")
    elif case == "link":
        saved = path.rename(isolated / "saved")
        path.symlink_to(saved)
    elif case == "registered":
        put(target / "mmx/profiles/local.json", b"data\r\n")
    elif case == "unregistered":
        assert "mmx/tests/extra.cjs" not in pins
        put(target / "mmx/tests/extra.cjs", b"unregistered change")
    else:
        if case in {"inactive", "no_layout"}:
            data["state"] = "staging"
            if case == "no_layout":
                (target / "agy").rename(isolated / "saved")
        elif case == "format":
            data["format"] = 2
        elif case == "required":
            pins.pop("mmx/profiles/local.json")
        elif case == "slot":
            monkeypatch.setenv("MMX_GLOBAL_SLOT", "1")
        elif case == "foreign":
            pins["other/x"] = "f" * 64
        elif case == "path":
            pins["agy/../file"] = "a" * 64
        elif case == "digest":
            pins["agy/example.js"] = "A" * 64
        data["release_id"] = "a" * 64 if case == "id" else inventory_id(pins)
        put_json(path, data)
    expect("mmx", reason)
    assert not (source / MODULE.JOINT_MARKER).exists()


def test_legacy_root_comes_from_source_only(isolated):
    legacy = isolated / "home/.claude/skills/mmx"
    source, _ = fixture(isolated, legacy=legacy)
    expect("mmx", "joint_marker_missing")
    put(source / "mmx/scripts/mmx-chat.js", 'const VERSION = "1.2.3";\n')
    expect("mmx", "legacy_root_invalid")


def test_source_integrity_is_checked(isolated):
    source, _ = fixture(isolated)
    put(source / "zcode/scripts/review.js", "changed")
    expect("zcode", "zcode_digest_mismatch")
    joint(source)
    put(source / "mmx/profiles/local.json", "changed")
    expect("mmx", "joint_digest_mismatch")


def test_non_regular_and_unreadable_files_fail_closed(isolated, monkeypatch):
    source, target = fixture(isolated)
    if hasattr(os, "mkfifo"):
        os.mkfifo(target / "zcode/pipe")
        expect("zcode", "unsafe_tree")
    original = Path.read_bytes

    def read(path):
        if path == source / "mmx/tests/extra.cjs":
            raise PermissionError("simulated read failure")
        return original(path)

    monkeypatch.setattr(Path, "read_bytes", read)
    expect("mmx", "read_error")


def test_listing_and_missing_sources_are_explicit(isolated):
    proc = cli(isolated, "--list")
    assert proc.returncode == 0
    assert all(name in proc.stdout for name in NAMES)
    listing = json.loads(cli(isolated, "--list", "--json").stdout)
    assert sorted(listing["managed"]) == sorted(listing["skills"]) == sorted(NAMES)
    before = snapshot(isolated)
    proc = cli(isolated, "--apply", "--relink", "--target", "claude", "--json")
    assert proc.returncode == 1
    assert [(r["skill"], r["reason"]) for r in json.loads(proc.stdout)["rows"]] == [
        (name, "source_missing") for name in sorted(NAMES)
    ]
    assert snapshot(isolated) == before
    assert cli(isolated, "--skill", "absent").returncode == 2


@pytest.mark.parametrize("args", MODES)
def test_registered_missing_target_creates_no_parent(isolated, args):
    fixture(isolated)
    before = snapshot(isolated)
    proc = cli(isolated, "--target", "codex", "--json", *args)
    assert proc.returncode == 1
    rows = json.loads(proc.stdout)["rows"]
    assert len(rows) == 3
    assert all((r["state"], r["reason"]) == ("refused", "not_installed") for r in rows)
    assert snapshot(isolated) == before


@pytest.mark.parametrize("selection", ("ordinary", "mixed", "all"))
@pytest.mark.parametrize("as_json", (False, True))
def test_selection_and_partial_application(isolated, selection, as_json):
    src = isolated / "repo/skills"
    put(src / "demo/SKILL.md")
    put(src / "unused/SKILL.md")
    args = ["--apply", "--target", "claude", "--with-deps"]
    if selection != "all":
        args.extend(["--skill", "demo"])
    if selection == "mixed":
        for name in NAMES:
            args.extend(["--skill", name])
    if as_json:
        args.append("--json")
    proc = cli(isolated, *args)
    partial = selection != "ordinary"
    assert proc.returncode == int(partial), proc.stderr
    dest = isolated / "home/.claude/skills"
    assert (dest / "demo").resolve() == src / "demo"
    assert (dest / "unused").is_symlink() == (selection == "all")
    assert not any((dest / name).exists() or (dest / name).is_symlink() for name in NAMES)
    if as_json:
        data = json.loads(proc.stdout)
        assert data["partial"] is partial and data["ok"] is not partial
        assert data["dependencies"] == []
        assert all(row["reason"] and row["state"] for row in data["rows"])
        states = {r["skill"]: (r["state"], r["reason"]) for r in data["rows"]}
        assert states["demo"] == ("linked", "linked")
        if partial:
            assert all(states[name] == ("refused", "source_missing") for name in NAMES)
        else:
            assert data["skills"] == ["demo"] and list(states) == ["demo"]
    else:
        assert "demo" in proc.stdout and "linked" in proc.stdout
        assert ("部分应用" in proc.stdout) is partial
        for name in NAMES:
            assert (name in proc.stdout) is partial
        assert proc.stdout.count("source_missing") == (3 if partial else 0)


@pytest.mark.parametrize("as_json", (False, True))
def test_matching_install_success_and_uninstall_refusal(isolated, as_json):
    fixture(isolated)
    args = ["--json"] if as_json else []
    before = snapshot(isolated)
    proc = cli(isolated, "--apply", "--with-deps", *args)
    assert proc.returncode == 0 and "matched" in proc.stdout
    proc = cli(isolated, "--uninstall", *args)
    assert proc.returncode == 1 and "uninstall_forbidden" in proc.stdout
    assert snapshot(isolated) == before


def test_deps_are_only_passed_ordinary_skills(isolated, monkeypatch):
    source, _ = fixture(isolated)
    put(source / "demo/SKILL.md")
    (source / "get-biji").symlink_to(source / "mmx", target_is_directory=True)
    seen = []

    def record(skills, *args):
        seen.append([s.name for s in skills])
        return []

    monkeypatch.setattr(MODULE, "install_dependencies", record)
    monkeypatch.setattr(MODULE, "check_dependencies", record)
    assert MODULE.main(["--apply", "--with-deps", "--json"]) == 1
    assert seen == [["demo"], ["demo"]]


def test_ordinary_discovery_deduplicates_casefolded_names(isolated):
    skills = isolated / "repo/skills"
    put(skills / "Demo/SKILL.md")
    if not (skills / "demo").exists():
        put(skills / "demo/SKILL.md")
    assert [s.name for s in MODULE.discover_skills(["DEMO"])] == ["Demo"]


@pytest.mark.parametrize("name", NAMES)
def test_casefold_collision_cannot_become_an_ordinary_skill(isolated, name):
    src, target = fixture(isolated)
    original = src / name
    variant = src / name.upper()
    if variant.exists():  # Probe this volume's actual behavior, including APFS.
        original.rename(isolated / "moved").rename(variant)
    else:
        put(variant / "SKILL.md")
    before = snapshot(isolated)
    proc = cli(isolated, "--skill", name.upper(), "--json", "--apply", "--relink")
    assert proc.returncode == 1
    rows = json.loads(proc.stdout)["rows"]
    assert [(r["state"], r["reason"]) for r in rows] == [("refused", "managed_alias")]
    assert (target / name).is_dir() and before == snapshot(isolated)


@pytest.mark.parametrize("name", NAMES)
def test_source_alias_even_without_skill_md(isolated, name):
    source, _ = fixture(isolated)
    (source / "alias").symlink_to(source / name, target_is_directory=True)
    before = snapshot(isolated)
    proc = cli(isolated, "--skill", "alias", "--apply", "--relink", "--json")
    assert proc.returncode == 1
    assert json.loads(proc.stdout)["rows"][0]["reason"] == "managed_alias"
    assert snapshot(isolated) == before


def test_internal_target_ancestor_is_resolved(isolated):
    _, target = fixture(isolated)
    physical = target.parent.rename(isolated / "physical")
    target.parent.symlink_to("../physical", target_is_directory=True)
    before = snapshot(isolated)
    proc = cli(isolated, "--apply", "--relink", "--json")
    assert proc.returncode == 0, proc.stderr
    rows = json.loads(proc.stdout)["rows"]
    assert len(rows) == 3
    assert all(r["state"] == "consistent" and Path(r["path"]).parent == physical / "skills"
               for r in rows)
    assert snapshot(isolated) == before


@pytest.mark.parametrize("mode", ("apply", "uninstall"))
@pytest.mark.parametrize("attack", ("row_name", "source", "entry", "ancestor", "other_root"))
def test_forged_ordinary_rows_hit_write_gate(isolated, mode, attack):
    source, target = fixture(isolated)
    normal = source / "demo"
    put(normal / "SKILL.md")
    path = target / "demo"
    if attack == "source":
        normal = source / "mmx"
    elif attack == "entry":
        path = target / "ZCODE"
    elif attack == "ancestor":
        (isolated / "redirect").symlink_to(target / "mmx", target_is_directory=True)
        path = isolated / "redirect/new/entry"
    elif attack == "other_root":
        path = target / "zcode-mmx-review/scripts/demo"
    row = MODULE.Row("MMX" if attack == "row_name" else "demo", "codex", "personal",
                     path, MODULE.MISSING if mode == "apply" else MODULE.LINKED,
                     roots=(target, isolated / "home/.codex/skills"))
    before = snapshot(isolated)
    if mode == "apply":
        MODULE.apply_row(row, normal, relink=True, dry_run=False)
    else:
        MODULE.uninstall_row(row, normal, dry_run=False)
    assert (row.state, row.reason) == ("refused", "managed_alias")
    assert snapshot(isolated) == before


def test_guard_covers_leaf_link_and_backup_destination(isolated, monkeypatch):
    source, target = fixture(isolated)
    normal = source / "demo"
    put(normal / "SKILL.md")
    put(target / "demo")
    alias = target / "link"
    alias.symlink_to(source / "zcode", target_is_directory=True)
    row = make_row(target / "demo", normal, MODULE.PLAIN_FILE)
    monkeypatch.setattr(MODULE, "backup_path", lambda _: target / "mmx/backup")
    before = snapshot(isolated)
    with pytest.raises(MODULE.Refusal):
        MODULE.apply_row(row, normal, relink=True, dry_run=False)
    with pytest.raises(MODULE.Refusal):
        MODULE.remove_link(alias, (target,))
    with pytest.raises(MODULE.Refusal):
        MODULE.create_link(target / "mmx/new/demo", normal, (target,))
    assert snapshot(isolated) == before


@pytest.mark.parametrize("case", [
    "sentinel", "sentinel_link", "relative", "filesystem_root", "nonexistent", "root_link",
    "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "cwd", "target", "source",
    "second_hop", "dotdot", "case_variant", "ordinary_link", "skill_md",
])
def test_isolation_before_access(isolated, case):
    fake = isolated.with_name(isolated.name + "-outside")
    fake.mkdir()
    put(fake / "keep")
    source = isolated / "repo/skills"
    put(source / "demo/SKILL.md")
    home = isolated / "home"
    overrides = {}
    cwd = None
    if case in ("sentinel", "sentinel_link"):
        sentinel = isolated / MODULE.SENTINEL
        saved = sentinel.rename(isolated / "saved")
        if case == "sentinel_link":
            sentinel.symlink_to(saved)
    elif case in ("relative", "filesystem_root", "nonexistent", "root_link"):
        if case == "root_link":
            (fake / "alias").symlink_to(isolated, target_is_directory=True)
        overrides[MODULE.SIM_ENV] = {"relative": "..", "filesystem_root": isolated.anchor,
                                     "nonexistent": str(isolated / "absent"),
                                     "root_link": str(fake / "alias")}[case]
    elif case == "cwd":
        cwd = fake
    elif case == "target":
        (home / ".claude").symlink_to(fake, target_is_directory=True)
    elif case == "source":
        source.rename(isolated / "saved")
        source.symlink_to(fake, target_is_directory=True)
    elif case == "second_hop":
        (home / ".claude").symlink_to("../bridge", target_is_directory=True)
        (isolated / "bridge").symlink_to(fake, target_is_directory=True)
    elif case == "dotdot":
        (home / ".claude").symlink_to("../../" + fake.name, target_is_directory=True)
    elif case == "case_variant":
        twin = isolated.with_name(isolated.name.swapcase())
        if not twin.exists():  # Case-sensitive volume: create a distinct sibling.
            twin.mkdir()
        else:
            assert twin.samefile(isolated)
        overrides["HOME"] = str(twin / "home")
    elif case == "ordinary_link":
        (home / ".claude/skills").mkdir(parents=True)
        (home / ".claude/skills/demo").symlink_to(fake, target_is_directory=True)
    elif case == "skill_md":
        (source / "demo/SKILL.md").rename(isolated / "saved")
        (source / "demo/SKILL.md").symlink_to(fake / "keep")
    else:
        overrides[case] = str(fake)
    before = snapshot(fake), snapshot(isolated)
    proc = cli(isolated, "--apply", "--relink", "--target", "claude", "--skill", "demo",
               overrides=overrides, cwd=cwd)
    assert proc.returncode == 3, (proc.stdout, proc.stderr)
    assert MODULE.SIM_ENV in proc.stderr and not proc.stdout
    assert before == (snapshot(fake), snapshot(isolated))


def test_resolver_never_stats_an_external_link_target(isolated, monkeypatch):
    outside = isolated.with_name(isolated.name + "-outside")
    (isolated / "hop").symlink_to(outside, target_is_directory=True)
    original = MODULE._kind
    seen = []

    def observe(path):
        seen.append(path)
        assert path.is_relative_to(isolated)
        return original(path)

    monkeypatch.setattr(MODULE, "_kind", observe)
    with pytest.raises(MODULE.IsolationError):
        MODULE._resolve(isolated / "hop/child")
    assert seen == [isolated / "hop"]


def test_simulation_rejects_password_database_home_and_ancestors(isolated, monkeypatch):
    if os.name == "posix":
        from types import SimpleNamespace

        for account in (isolated, isolated / "nested/home"):
            monkeypatch.setattr(MODULE.pwd, "getpwuid", lambda uid: SimpleNamespace(pw_dir=str(account)))
            assert MODULE.main(["--list"]) == MODULE.ISOLATION_EXIT


@pytest.mark.skipif(os.name != "nt", reason="NTFS junction creation requires Windows cmd /c mklink /J")
def test_windows_junction_is_a_refused_managed_link(isolated):
    source, target = fixture(isolated)
    path = target / "mmx"
    path.rename(isolated / "saved")
    subprocess.run(["cmd", "/c", "mklink", "/J", str(path), str(source / "mmx")], check=True)
    expect("mmx", "target_link")
    assert MODULE.link_target(path) == (source / "mmx").resolve()


def test_target_root_must_not_borrow_the_repository(isolated):
    source, target = fixture(isolated)
    target.rename(isolated / "saved")
    target.symlink_to(source, target_is_directory=True)
    before = snapshot(isolated)
    proc = cli(isolated, "--apply", "--relink", "--json")
    assert proc.returncode == 1
    rows = json.loads(proc.stdout)["rows"]
    assert len(rows) == 3 and all(r["reason"] == "managed_alias" for r in rows)
    assert snapshot(isolated) == before


def test_dynamic_legacy_expression_is_not_a_literal(isolated):
    source, _ = fixture(isolated)
    put(source / "mmx/scripts/mmx-chat.js",
        'const VERSION = "1.2.3";\nconst LEGACY_MANAGED_ROOT = "/a" + "/mmx";\n')
    expect("mmx", "legacy_root_invalid")


def test_escaping_dependency_is_rejected_before_ordinary_mutations(isolated):
    fake = isolated.with_name(isolated.name + "-outside")
    fake.mkdir()
    source = isolated / "repo/skills"
    put(source / "demo/SKILL.md")
    put(source / "get-biji/SKILL.md")
    (source / "get-biji/node_modules").symlink_to(fake, target_is_directory=True)
    before = snapshot(fake), snapshot(isolated)
    proc = cli(isolated, "--target", "claude", "--apply", "--with-deps")
    assert proc.returncode == 3
    assert before == (snapshot(fake), snapshot(isolated))


def test_guard_checks_intermediate_alias_even_when_next_link_leaves_it(isolated):
    source, target = fixture(isolated)
    other = isolated / "other"
    other.mkdir()
    (isolated / "alias").symlink_to(source / "mmx", target_is_directory=True)
    (source / "mmx/out").symlink_to(other, target_is_directory=True)
    path = isolated / "alias/out/demo"
    assert path.resolve() == other / "demo"
    with pytest.raises(MODULE.Refusal):
        MODULE.guard_write(path, roots=(target,))


@pytest.mark.parametrize("preserve_pin,changed,reason", [
    (False, "batch-wrapper-preload.cjs", "content_mismatch"),
    (True, "batch-wrapper-preload.cjs", "content_mismatch"),
    (True, "native-budget-fixture.cjs", "joint_digest_mismatch"),
])
def test_real_joint_pins_do_not_mask_cjs_drift(isolated, preserve_pin, changed, reason):
    _, target = fixture(isolated, real=True)
    marker = joint(target)
    pins = marker["files"]
    # repin-release.js --base-manifest can retain a reviewed CJS pin.
    extra = "mmx/tests/fixtures/native-budget-fixture.cjs"
    assert extra not in pins and "mmx/tests/fixtures/batch-wrapper-preload.cjs" not in pins
    if preserve_pin:
        pins[extra] = digest((target / extra).read_bytes())
        marker["release_id"] = inventory_id(pins)
        put_json(target / MODULE.JOINT_MARKER, marker)
    expect("mmx", "matched")
    path = target / "mmx/tests/fixtures" / changed
    assert path.is_file()
    put(path, b"fixture changed\n")
    expect("mmx", reason)
