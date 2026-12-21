#!/usr/bin/env python3
"""Archive local build artifacts and the dependency evidence supplied for them."""

import argparse
import ctypes
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import tomllib
import unicodedata
from contextlib import suppress
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from urllib.parse import quote, urlsplit

REPORTS = ("sbom.cdx.json", "release.txt", "SHA256SUMS")
SHA = r"[0-9a-fA-F]{40}"

def require(condition, message):
    if not condition:
        raise ValueError(message)

def property_entry(name, value):
    return {"name": "local:" + name, "value": value}

def git(repo, *args):
    return subprocess.check_output(["git", "-C", repo, *args], text=True, stderr=subprocess.STDOUT).strip()

def revision(args):
    build = None
    checksums = {}
    for line in args.build_info.read_text(encoding="utf-8").splitlines():
        if match := re.fullmatch(r"commit:[ \t]+(" + SHA + r")[ \t]*", line):
            require(build is None, "Duplicate build info commit")
            build = match[1].lower()
        elif match := re.fullmatch(r"file: (.+) sha256: ([0-9a-fA-F]{64})", line):
            name, checksum = match.groups()
            require(name not in checksums, f"Duplicate build info filename: {name}")
            checksums[name] = checksum.lower()
        else:
            raise ValueError(f"Invalid build info line: {line}")
    require(build, "Build info must contain a commit line with a 40-digit hex SHA")
    choice = args.commit if args.commit is not None else build
    require(re.fullmatch(r"[a-fA-F0-9]{4,40}", choice), "Expected a hex commit SHA without -dirty")
    require(git(args.repo, "cat-file", "-t", choice) == "commit", "Revision is not a Git commit")
    commit = git(args.repo, "rev-parse", "--verify", choice)
    require(build == commit, "Build info commit does not match --commit")
    return commit, checksums

def record(args):
    commit = git(args.repo, "rev-parse", "--verify", "HEAD")
    lines = [f"commit: {commit}"]
    names = set()
    for path in args.artifact:
        require(path.name.isprintable() and "\\" not in path.name, f"Invalid filename: {path}")
        require(path.name not in names, f"Duplicate artifact filename: {path.name}")
        names.add(path.name)
        lines.append(f"file: {path.name} sha256: {copy_verified(path)}")
    require(not git(args.repo, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=none")
            and git(args.repo, "rev-parse", "--verify", "HEAD") == commit,
            "Tracked working tree is dirty or HEAD changed")
    with args.out_file.open("x", encoding="utf-8") as output:
        output.write("\n".join(lines) + "\n")
    return args.out_file

def npm(data, library, edges):
    packages = data["packages"]
    require(data["lockfileVersion"] in (2, 3) and isinstance(packages[""], dict),
            "Expected npm lockfile version 2 or 3 with a root package")
    refs = {"": "build"}
    for path, entry in packages.items():
        if path and not entry.get("dev") and not entry.get("link"):
            name = entry.get("name", path.rsplit("node_modules/", 1)[-1])
            refs[path] = library("npm", name, entry["version"])
    for path, entry in packages.items():
        if entry.get("link") and not entry.get("dev"):
            refs[path] = refs[entry["resolved"]]
    for path in refs:
        entry = packages[path]
        optional = entry.get("optionalDependencies", {})
        peers = entry.get("peerDependencies", {})
        peer_meta = entry.get("peerDependenciesMeta", {})
        required = (entry.get("dependencies", {}).keys() - optional.keys()) | {
            name for name in peers if not peer_meta.get(name, {}).get("optional")
        }
        for name in sorted(required | optional.keys() | peers.keys()):
            for parent in (PurePosixPath(path), *PurePosixPath(path).parents):
                candidate = (parent / "node_modules" / name).as_posix()
                if parent.name != "node_modules" and candidate in packages:
                    if candidate in refs:
                        edges[refs[path]].add(refs[candidate])
                    break
            else:
                candidate = None
            require(name not in required or candidate in refs,
                    f"Missing required npm dependency: {name} ({path or 'root'})")

def cargo(data, library, edges, root):
    packages, version = data.get("package", []), data.get("version", 1)
    require(isinstance(packages, list) and type(version) is int and version in (1, 2, 3, 4),
            "Unknown Cargo lock format")
    if "root" in data:
        packages = [data["root"], *packages]
        root = (data["root"]["name"], data["root"]["version"], None)
    refs = {}
    for entry in packages:
        key = (entry["name"], entry["version"], entry.get("source"))
        require(key not in refs, f"Duplicate Cargo package: {key}")
        refs[key] = "build" if key == root else library("cargo", *key[:2])
    if root not in refs:
        edges["build"].update(ref for key, ref in refs.items() if key[2] is None)
    for entry in packages:
        ref = refs[entry["name"], entry["version"], entry.get("source")]
        for dependency in entry.get("dependencies", []):
            parts = dependency.removesuffix(")").replace(" (", " ", 1).split(" ", 2)
            matches = [target for key, target in refs.items() if key[:len(parts)] == tuple(parts)]
            require(len(matches) == 1, f"Unresolved or ambiguous Cargo dependency: {dependency}")
            edges[ref].add(matches[0])

def swift(data, library, edges):
    require(data["version"] in (2, 3) and isinstance(data["pins"], list),
            "Expected Swift pins version 2 or 3")
    for pin in data["pins"]:
        location = pin["location"]
        url = urlsplit(re.sub(r"^[^/@]+@([^:]+):", r"ssh://\1/", location))
        state = pin["state"]
        if pin.get("kind") == "registry":
            name = pin["identity"].replace(".", "/", 1)
        else:
            require(url.hostname, f"Swift pin needs a repository host: {location}")
            name = url.hostname + url.path.rstrip("/").removesuffix(".git")
        require(name.count("/") >= (1 if pin.get("kind") == "registry" else 2),
                f"Invalid Swift pin location: {location}")
        edges["build"].add(library("swift", name, state.get("version") or state["revision"]))

def digest(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()

def copy_verified(source, target=None):
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as original:
        info = os.fstat(original.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size, f"Missing or empty regular file: {source}")
        expected = digest(original)
        if target is None:
            return expected
        original.seek(0)
        with target.open("xb") as copy:
            shutil.copyfileobj(original, copy)
    with target.open("rb") as copy:
        require(digest(copy) == expected, f"Copy checksum differs from source: {source}")
    return expected

def publish(stage, target):
    # Exclusive rename keeps an existing destination intact even if it is empty.
    libc = ctypes.CDLL(None, use_errno=True)
    source, dest = os.fsencode(stage), os.fsencode(target)
    if sys.platform == "darwin":
        result = libc.renamex_np(source, dest, ctypes.c_uint(4))  # RENAME_EXCL
    elif sys.platform == "linux":
        result = libc.renameat2(-100, source, -100, dest, ctypes.c_uint(1))  # AT_FDCWD, RENAME_NOREPLACE
    else:
        raise ValueError("Exclusive directory rename requires macOS or Linux")
    if result:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), target)

def archive(args):
    require(args.lock or args.component, "Supply at least one dependency evidence option")
    slug = re.sub(r"[^a-z0-9]+", "-", args.product.lower()).strip("-")
    require(slug and args.product.isprintable(), "Invalid product name")
    require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._+\-]*", args.version), "Invalid version")
    files = args.artifact + args.lock
    names = [path.name for path in files] + list(REPORTS)
    unique = {unicodedata.normalize("NFC", name.casefold()) for name in names}
    require(len(unique) == len(names), "Duplicate or reserved archive filename")
    for path in files + [args.build_info]:
        require(path.name.isprintable() and "\\" not in path.name, f"Invalid filename: {path}")
        require(not path.is_symlink() and path.is_file(), f"Missing file or symlink refused: {path}")
    commit, checksums = revision(args)
    repo = Path(git(args.repo, "rev-parse", "--show-toplevel")).resolve()
    product = args.out.resolve() / slug
    require(not args.out.is_symlink() and not product.is_symlink(), "Output symlink refused")
    require(not any(p == repo or (p.exists() and p.samefile(repo)) for p in (product, *product.parents)),
            "Output directory is inside the repository")
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    target = product / f"{args.version}-{commit[:7]}-{stamp}"
    created = []
    try:
        for directory in reversed((product, *product.parents)):
            if not directory.exists():
                try:
                    directory.mkdir()
                    created.append(directory)
                except FileExistsError:
                    pass
        with tempfile.TemporaryDirectory(prefix=".release-", dir=product) as stage:
            build_archive(Path(stage), args, repo, commit, checksums)
            publish(stage, target)
    except BaseException:
        for directory in reversed(created):
            with suppress(OSError):
                directory.rmdir()
        raise
    return target

def build_archive(stage, args, repo, commit, checksums):
    components, edges, coverage = {}, {"build": set()}, []

    def library(kind, name, version):
        require(isinstance(name, str) and name and isinstance(version, str) and version,
                f"Invalid {kind} package name or version")
        purl = f"pkg:{kind}/{quote(name, safe='/')}@{quote(version, safe='')}"
        ref, index = purl, 1
        while ref in components:
            index += 1
            ref = f"{purl}#{index}"
        components[ref] = {"type": "library", "name": name, "version": version, "bom-ref": ref, "purl": purl}
        edges.setdefault(ref, set())
        return ref

    release = [f"product={args.product}", f"version={args.version}", f"commit={commit}"]
    for path in args.artifact:
        checksum = copy_verified(path, stage / path.name)
        require(path.name in checksums, f"Missing build info checksum: {path.name}")
        require(checksum == checksums[path.name], f"Build info checksum differs: {path.name}")
        ref = "file:" + path.name
        components[ref] = {"type": "file", "name": path.name, "bom-ref": ref,
                           "hashes": [{"alg": "SHA-256", "content": checksum}]}
        release.append(f"file={path.name} sha256={checksum}")
    for path in args.lock:
        absolute = Path(os.path.abspath(path))
        require(absolute.is_relative_to(repo) and absolute == path.resolve(),
                f"Lock file must be inside the repository without symlinks: {path}")
        relative = absolute.relative_to(repo)
        listing = git(repo, "ls-tree", "--full-tree", commit, "--", f":(literal){relative.as_posix()}")
        require(listing.startswith(("100644 blob ", "100755 blob ")),
                f"Lock file is not tracked in commit {commit}: {path}")
        blob = listing.split()[2]
        copy_verified(path, stage / path.name)
        committed = subprocess.check_output(["git", "-C", repo, "cat-file", "blob", blob],
                                            stderr=subprocess.STDOUT)
        require((stage / path.name).read_bytes() == committed, f"Lock file differs from commit {commit}: {path}")
        try:
            raw = (stage / path.name).read_text(encoding="utf-8")
            if raw.lstrip().startswith("{"):
                data = json.loads(raw)
                reader = npm if "lockfileVersion" in data else swift
                reader(data, library, edges)
            else:
                data = tomllib.loads(raw)
                require("package" in data or "root" in data or (path.name == "Cargo.lock" and set(data) == {"version"}),
                        "Unknown lock format")
                manifest = relative.with_name("Cargo.toml")
                root = None
                if git(repo, "ls-tree", "--full-tree", commit, "--", f":(literal){manifest.as_posix()}"):
                    manifest_data = tomllib.loads(git(repo, "show", f"{commit}:{manifest.as_posix()}"))
                    package = manifest_data.get("package", {})
                    version = package.get("version")
                    if version == {"workspace": True}:
                        version = manifest_data["workspace"]["package"]["version"]
                    root = (package.get("name"), version, None)
                cargo(data, library, edges, root)
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise ValueError(f"Invalid lock {path}: {error}") from error
        coverage.append(f"lock {path.name}")
    for declaration in args.component:
        name, _, version = declaration.partition("=")
        require(name.strip() and version.strip() and declaration.isprintable(), "Expected component NAME=VERSION")
        ref = "declared:" + declaration
        components[ref] = {"type": "library", "bom-ref": ref, "name": name, "version": version,
                           "properties": [property_entry("provenance", "declared")]}
        edges["build"].add(ref)
        edges[ref] = set()
        coverage.append(f"declared {declaration}")

    app = {"type": "application", "name": args.product, "version": args.version, "bom-ref": "build"}
    bom = {"bomFormat": "CycloneDX", "specVersion": "1.6",
           "metadata": {"component": app, "properties": [property_entry("source-revision", commit),
                        property_entry("coverage", "; ".join(coverage))]},
           "components": list(components.values()),
           "dependencies": [{"ref": ref, "dependsOn": sorted(deps)} for ref, deps in edges.items()],
           "compositions": [{"aggregate": "incomplete", "assemblies": ["build"]}]}
    (stage / REPORTS[0]).write_text(json.dumps(bom, indent=2) + "\n", encoding="utf-8")
    (stage / REPORTS[1]).write_text("\n".join(release) + "\n", encoding="utf-8")
    sums = []
    for path in sorted(stage.iterdir()):
        with path.open("rb") as stream:
            sums.append(f"{digest(stream)}  {path.name}\n")
        path.chmod(0o400)
    checksums = stage / REPORTS[2]
    checksums.write_text("".join(sums), encoding="utf-8")
    checksums.chmod(0o400)

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("product", "version"):
        parser.add_argument("--" + name, required=True)
    for name in ("artifact", "lock", "component"):
        parser.add_argument("--" + name, action="append", default=[], required=name == "artifact",
                            type=str if name == "component" else Path)
    parser.add_argument("--build-info", type=Path, required=True)
    parser.add_argument("--commit")
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--out", type=Path, default=Path("/Volumes/Code/Projects/_cra-archiv"))
    action = archive
    argv = sys.argv[1:]
    if argv[:1] == ["record"]:
        parser = argparse.ArgumentParser(prog=f"{parser.prog} record", description="Record local build artifacts.")
        parser.add_argument("--repo", type=Path, default=Path.cwd())
        parser.add_argument("--out-file", type=Path, required=True)
        parser.add_argument("--artifact", type=Path, action="append", required=True)
        action, argv = record, argv[1:]
    try:
        print(action(parser.parse_args(argv)))
    except subprocess.CalledProcessError as error:
        parser.exit(1, f"Error: Git: {error.output.strip()}\n")
    except (OSError, ValueError, AttributeError) as error:
        parser.exit(1, f"Error: {error}\n")


if __name__ == "__main__":
    main()
