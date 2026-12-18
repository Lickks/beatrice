"""Location of the node-owned runtime trees charged to a digital employee."""

import hashlib
import json
import os
import re
from pathlib import Path

from awb_common.ownership import open_operator_dir


CHAT_FILES_ROOT = Path("tmp/chats")
EMPLOYEE_SHARED_HOME = "team-home"

TEAM_PRIVATE_HOME_DIRS = (".agents", ".claude", ".codex", ".m2", ".xdt-server")
TEAM_LEGACY_PUBLIC_TOOL_PATHS = (
    "bin", "opt", "jdk", "maven", ".local/bin", ".local/lib", ".local/share/pipx",
    ".local/share/mise", ".sdkman/candidates",
)


def employee_runtime_root(data_dir, operator_id: str) -> Path:
    digest = hashlib.sha256(json.dumps([operator_id], separators=(",", ":")).encode()).hexdigest()
    return Path(data_dir).resolve() / "team-runtime" / digest


def employee_turn_patches_root(data_dir, user_id: str) -> Path:
    return Path(data_dir) / "team-turn-patches" / hashlib.sha256(user_id.encode()).hexdigest()


def employee_published_root(data_dir, operator_id: str) -> Path:
    return Path(data_dir).resolve() / "team-git-published" / hashlib.sha256(operator_id.encode()).hexdigest()


def chat_temp_path(personal_root: Path, chat_id: str) -> Path:
    if not isinstance(chat_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", chat_id):
        raise ValueError("invalid chat id")
    if not personal_root.is_absolute() or ".." in personal_root.parts:
        raise ValueError("invalid operator path")
    return personal_root / CHAT_FILES_ROOT / chat_id


def prepare_chat_temp_path(personal_root: Path, chat_id: str, *, uid: int, gid: int) -> Path:
    path = chat_temp_path(personal_root, chat_id)
    root = open_operator_dir(Path(personal_root.anchor), personal_root.parts[1:],
                             uid=uid, gid=gid, create=False)
    try:
        fd = open_operator_dir(root, path.relative_to(personal_root).parts,
                               uid=uid, gid=gid, mode=0o700)
        try:
            os.fchown(fd, uid, gid)
            os.fchmod(fd, 0o700)
        finally:
            os.close(fd)
    finally:
        os.close(root)
    return path


def employee_shared_home(personal_root: Path) -> Path:
    """Employee-wide files managed using the authorized worksite terminal."""
    return personal_root / EMPLOYEE_SHARED_HOME


def prepare_employee_shared_home(operator) -> Path:
    """Keep existing employee-wide tool installs and never import private runtime homes."""
    import fcntl
    from shutil import copytree, rmtree
    from tempfile import mkdtemp

    from awb_common.fs_identity import as_operator

    personal = Path(operator.personal_root)
    shared = employee_shared_home(personal)
    legacy = personal / "home"
    uid, gid = operator.unix_uid, operator.unix_gid
    root = open_operator_dir(Path(personal.anchor), personal.parts[1:], uid=uid, gid=gid, create=False)
    try:
        home_fd = open_operator_dir(root, (shared.name,), uid=uid, gid=gid, mode=0o700)
        try:
            os.fchown(home_fd, uid, gid)
            os.fchmod(home_fd, 0o700)
        finally:
            os.close(home_fd)
    finally:
        os.close(root)
    with as_operator(uid, gid):
        lock_fd = os.open(shared / ".beatrice-home-migration", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(lock_fd, "r+", encoding="utf-8") as migration:
                lock_fd = -1
                fcntl.flock(migration, fcntl.LOCK_EX)
                if not migration.read():
                    for name in TEAM_LEGACY_PUBLIC_TOOL_PATHS:
                        source, target = legacy / name, shared / name
                        if (not source.is_dir() or source.resolve() != source
                                or target.exists() or target.is_symlink()):
                            continue
                        if target.parent.resolve() != target.parent:
                            raise ValueError("invalid shared employee tool directory")
                        target.parent.mkdir(parents=True, exist_ok=True)
                        staging = Path(mkdtemp(prefix=".tool-migration-", dir=shared))
                        try:
                            copied = staging / "data"
                            copytree(source, copied, symlinks=True)
                            for entry in copied.rglob("*"):
                                if not entry.is_symlink():
                                    continue
                                link = Path(os.readlink(entry))
                                if link.is_absolute() and link.is_relative_to(source):
                                    destination = copied / link.relative_to(source)
                                    entry.unlink()
                                    entry.symlink_to(os.path.relpath(destination, entry.parent))
                            copied.rename(target)
                        finally:
                            rmtree(staging)
                    migration.write("1\n")
                    migration.flush()
        finally:
            if lock_fd != -1:
                os.close(lock_fd)

        for name in ("bin", "opt", "workspaces", *TEAM_PRIVATE_HOME_DIRS):
            path = shared / name
            if path.resolve() != path:
                raise ValueError("shared employee HOME contains an invalid mount point")
            path.mkdir(mode=0o700, exist_ok=True)
    return shared


def employee_home_env(home: Path, *, private_home: Path | None = None) -> dict[str, str]:
    """The shell and both agent engines use the same public tool lookup."""
    homes = (home, private_home) if private_home is not None else (home,)
    path = [directory / part for directory in homes for part in ("bin", ".local/bin")]
    env = {"HOME": str(home)}
    for command, candidates in (
        ("java", ("opt/jdk", "jdk", ".sdkman/candidates/java/current")),
        ("mvn", ("opt/maven", "maven", ".sdkman/candidates/maven/current")),
    ):
        root = next((directory / name for directory in homes for name in candidates
                     if (directory / name / "bin" / command).is_file()), None)
        if root is not None:
            path.append(root / "bin")
            if command == "java":
                env["JAVA_HOME"] = str(root)
    env["PATH"] = os.pathsep.join(map(str, [*path, "/usr/local/bin", "/usr/bin", "/bin"]))
    # The JVM otherwise uses the operator's passwd entry, independent of HOME.
    env["JAVA_TOOL_OPTIONS"] = f"-Duser.home={home}"
    if private_home is not None:
        env["BEATRICE_LEGACY_HOME"] = str(private_home)
        env["XDG_CACHE_HOME"] = str(private_home / ".cache")
        env["GRADLE_USER_HOME"] = str(private_home / ".gradle")
        env["NPM_CONFIG_CACHE"] = str(private_home / ".npm")
        env["PIP_CACHE_DIR"] = str(private_home / ".cache" / "pip")
    return env


def seed_employee_maven_cache(operator, shared: Path, private_home: Path) -> None:
    """Copy the maintainer-prepared public seed into an isolated Maven repository."""
    from shutil import copyfile, copytree, rmtree
    from tempfile import mkdtemp

    from awb_common.fs_identity import as_operator

    with as_operator(operator.unix_uid, operator.unix_gid):
        source = shared / ".m2"
        target = private_home / ".m2"
        if target.resolve() != target or source.resolve() != source:
            raise ValueError("invalid employee Maven directory")
        repository = source / "repository"
        destination = target / "repository"
        if repository.is_dir() and repository.resolve() == repository and not os.path.lexists(destination):
            staged = Path(mkdtemp(prefix=".maven-seed-", dir=target))
            try:
                copytree(repository, staged / "repository", symlinks=True)
                if not os.path.lexists(destination):
                    (staged / "repository").rename(destination)
            except FileExistsError:
                # A concurrent start already initialized this scope.
                if not destination.is_dir():
                    raise
            finally:
                rmtree(staged)
        settings = source / "settings.xml"
        if settings.is_file() and settings.resolve() == settings:
            destination = target / "settings.xml"
            staged = Path(mkdtemp(prefix=".maven-settings-", dir=target))
            try:
                copyfile(settings, staged / "settings.xml")
                os.chmod(staged / "settings.xml", 0o600)
                try:
                    os.link(staged / "settings.xml", destination, follow_symlinks=False)
                except FileExistsError:
                    pass  # Existing per-scope settings retain their behavior.
            finally:
                rmtree(staged)
