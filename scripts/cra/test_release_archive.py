"""Offline release archive tests using temporary Git repositories."""

import argparse
import hashlib
import json
import stat
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import patch

import release_archive

TOOL = Path(release_archive.__file__).resolve()


class ReleaseArchiveTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "--quiet")
        self.git("config", "user.email", "test@example.invalid")
        self.git("config", "user.name", "Archive Test")
        self.git("config", "commit.gpgsign", "false")
        self.git("config", "core.hooksPath", str(self.root / "no-hooks"))
        self.tracked = self.repo / "source.txt"
        self.tracked.write_text("source\n")
        self.git("add", "source.txt")
        self.git("commit", "--quiet", "-m", "Fixture")
        self.commit = self.git("rev-parse", "HEAD")
        self.info = self.repo / "build-info.txt"
        self.artifact = self.write("built product.zip", "build bytes\n")
        self.out = self.root / "archive"
        self.assert_recorded()

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True).strip()

    def write(self, name, content):
        path = self.repo / name
        path.write_text(content, encoding="utf-8")
        return path

    def record(self, *artifacts):
        return self.run_tool("record", "--repo", self.repo, "--out-file", self.info,
                             *(arg for path in artifacts or (self.artifact,) for arg in ("--artifact", path)))

    def assert_recorded(self, *artifacts):
        result = self.record(*artifacts)
        self.assertEqual(result.returncode, 0, result.stderr)

    def commit_locks(self, *paths):
        self.git("add", "--", *map(str, paths))
        self.git("commit", "--quiet", "-m", "Lock fixture")
        self.commit = self.git("rev-parse", "HEAD")
        self.info = self.repo / f"build-info-{self.commit}.txt"
        self.assert_recorded()

    def run_tool(self, *args):
        return subprocess.run([sys.executable, "-B", str(TOOL), *map(str, args)],
                              capture_output=True, text=True, cwd=self.repo)

    def cli(self, *extra, artifact=None, build_info=True):
        path = self.artifact if artifact is None else artifact
        info = ("--build-info", self.info) if build_info else ()
        return self.run_tool("--product", "Local Product", "--version", "1.2.3",
                             "--repo", self.repo, "--out", self.out, "--artifact", path, *info, *extra)

    def verify_archive(self, *args):
        result = self.cli(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        directory = Path(result.stdout.strip())
        self.assertEqual(directory.parent, self.out / "local-product")
        self.assertRegex(directory.name, rf"^1\.2\.3-{self.commit[:7]}-\d{{8}}T\d{{6}}Z$")
        checksum = hashlib.sha256(self.artifact.read_bytes()).hexdigest()
        self.assertEqual((directory / self.artifact.name).read_bytes(), self.artifact.read_bytes())
        self.assertEqual((directory / "release.txt").read_text(),
                         f"product=Local Product\nversion=1.2.3\ncommit={self.commit}\n"
                         f"file={self.artifact.name} sha256={checksum}\n")
        self.assertEqual(
            (directory / "SHA256SUMS").read_text().splitlines(),
            [f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}"
             for path in sorted(directory.iterdir()) if path.name != "SHA256SUMS"],
        )
        self.assertTrue(all(stat.S_IMODE(path.stat().st_mode) == 0o400 for path in directory.iterdir()))
        bom = json.loads((directory / "sbom.cdx.json").read_text())
        self.assertEqual((bom["bomFormat"], bom["specVersion"]), ("CycloneDX", "1.6"))
        self.assertEqual(bom["metadata"]["component"], {
            "type": "application", "name": "Local Product", "version": "1.2.3", "bom-ref": "build",
        })
        props = {prop["name"]: prop["value"] for prop in bom["metadata"]["properties"]}
        self.assertEqual(props["local:source-revision"], self.commit)
        self.assertTrue(props["local:coverage"])
        self.assertEqual(bom["compositions"], [{"aggregate": "incomplete", "assemblies": ["build"]}])
        components = {component["bom-ref"]: component for component in bom["components"]}
        self.assertEqual(len(components), len(bom["components"]))
        file_component = components.pop(f"file:{self.artifact.name}")
        self.assertEqual(file_component["type"], "file")
        self.assertEqual(file_component["hashes"], [{"alg": "SHA-256", "content": checksum}])
        refs = set(components) | {"build", file_component["bom-ref"]}
        edges = {entry["ref"]: set(entry["dependsOn"]) for entry in bom["dependencies"]}
        self.assertLessEqual(set(edges) | set().union(*edges.values()), refs)
        for flag, path in zip(args, args[1:]):
            if flag == "--lock":
                self.assertEqual((directory / path.name).read_bytes(), path.read_bytes())
        return components, edges, props["local:coverage"]

    def failure(self, message, *args, artifact=None):
        result = self.cli(*args, artifact=artifact)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(message, result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        self.assertFalse(self.out.exists(), list(self.out.rglob("*")))

    def test_npm(self):
        packages = {
            "": {"dependencies": {"@scope/a": "1", "b": "1"},
                 "optionalDependencies": {"opt": "1", "missing": "1"}},
            "node_modules/@scope/a": {"version": "1.0", "dependencies": {"b": "2", "shared": "1"}},
            "node_modules/@scope/a/node_modules/b": {"version": "2.0", "dependencies": {"shared": "1"}},
            "node_modules/b": {"version": "1.0"},
            "node_modules/opt": {"version": "1.0", "optionalDependencies": {"shared": "1"}},
            "node_modules/opt/node_modules/shared": {"version": "1.0"},
            "node_modules/shared": {"version": "1.0", "devOptional": True},
            "node_modules/dev": {"version": "1.0", "dev": True},
        }
        for version in (2, 3):
            with self.subTest(version=version):
                self.out = self.root / f"archive-{version}"
                lock = self.write("package-lock.json", json.dumps({"lockfileVersion": version, "packages": packages}))
                self.commit_locks(lock)
                components, edges, coverage = self.verify_archive("--lock", lock)
                a, b1, b2, opt, shared = ("pkg:npm/" + ident for ident in
                                          ("%40scope/a@1.0", "b@1.0", "b@2.0", "opt@1.0", "shared@1.0"))
                shared_refs = {ref for ref, component in components.items() if component["purl"] == shared}
                self.assertEqual(len(shared_refs), 2)
                self.assertEqual(set(components), {a, b1, b2, opt} | shared_refs)
                self.assertEqual(edges["build"], {a, b1, opt})
                self.assertEqual(edges[a], {b2} | edges[b2])
                self.assertEqual(len(edges[b2]), 1)
                self.assertEqual(len(edges[opt]), 1)
                self.assertEqual(edges[b2] | edges[opt], shared_refs)
                self.assertIn(lock.name, coverage)

    def test_cargo(self):
        lock = self.write("Cargo.lock", """
version = 4
[[package]]
name = "local"
version = "1.0"
dependencies = ["crate 1.0 (git+https://example.invalid/crate#1234)"]
[[package]]
name = "workspace"
version = "1.0"
dependencies = ["leaf", "local", "crate 1.0 (registry+https://example.invalid)"]
[[package]]
name = "crate"
version = "1.0"
source = "registry+https://example.invalid"
dependencies = ["crate 2.0 (registry+https://example.invalid)"]
[[package]]
name = "crate"
version = "1.0"
source = "git+https://example.invalid/crate#1234"
[[package]]
name = "crate"
version = "2.0"
source = "registry+https://example.invalid"
dependencies = ["leaf"]
[[package]]
name = "leaf"
version = "1.0"
source = "registry+https://example.invalid"
""")
        manifest = self.write("Cargo.toml", '[package]\nname = "workspace"\nversion = "1.0"\n')
        self.commit_locks(lock, manifest)
        components, edges, _ = self.verify_archive("--lock", lock)
        first, second, leaf, local = ("pkg:cargo/" + key for key in ("crate@1.0", "crate@2.0", "leaf@1.0", "local@1.0"))
        self.assertEqual(edges["build"], {first, leaf, local})
        self.assertEqual(edges[first], {second})
        self.assertEqual(edges[second], {leaf})
        git_ref, = edges[local]
        self.assertNotEqual(first, git_ref)
        self.assertEqual(components[git_ref]["purl"], first)
        self.assertEqual(set(components), {first, git_ref, second, leaf, local})

    def test_swift_pins(self):
        for version in (2, 3):
            with self.subTest(version=version):
                self.out = self.root / f"archive-{version}"
                lock = self.write("Package.resolved", json.dumps({"version": version, "pins": [{
                    "identity": "example", "location": "https://github.com/Test/Example.git",
                    "kind": "remoteSourceControl", "state": {"revision": "abcd"},
                }]}))
                self.commit_locks(lock)
                components, edges, _ = self.verify_archive("--lock", lock)
                self.assertEqual(set(components), {"pkg:swift/github.com/Test/Example@abcd"})
                self.assertEqual(edges["build"], set(components))

    def test_declared_component_and_build_info(self):
        self.tracked.write_text("dirty after local build\n")
        components, edges, coverage = self.verify_archive("--component", "Engine=2.1")
        self.assertEqual(edges["build"], set(components))
        self.assertIn("declared", coverage)
        self.assertIn({"name": "local:provenance", "value": "declared"},
                      components["declared:Engine=2.1"]["properties"])

    def test_record_dirty_tree(self):
        self.tracked.write_text("dirty\n")
        self.info = self.repo / "dirty-info.txt"
        for staged in (False, True):
            with self.subTest(staged=staged):
                if staged:
                    self.git("add", str(self.tracked))
                result = self.record()
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("dirty", result.stderr)
                self.assertFalse(self.info.exists())

    def test_build_info_required(self):
        result = self.cli("--component", "Engine=1", build_info=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("--build-info", result.stderr)
        self.assertFalse(self.out.exists())

    def test_record_multiple_artifacts_and_verify_bytes(self):
        extra = self.write("second artifact.zip", "more build bytes")
        self.failure("Missing build info checksum", "--component", "Engine=1", "--artifact", extra)
        self.info = self.repo / "multiple.txt"
        self.assert_recorded(self.artifact, extra)
        self.assertEqual(self.info.read_text().splitlines(), [
            f"commit: {self.commit}",
            *(f"file: {path.name} sha256: {hashlib.sha256(path.read_bytes()).hexdigest()}"
              for path in (self.artifact, extra)),
        ])
        result = self.cli("--component", "Engine=1", "--artifact", extra)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((Path(result.stdout.strip()) / extra.name).read_bytes(), extra.read_bytes())
        self.out = self.root / "another-archive"
        extra.write_bytes(b"changed")
        self.failure("Build info checksum differs", "--component", "Engine=1", "--artifact", extra)

    def test_wrong_build_info_commit(self):
        self.git("commit", "--quiet", "--allow-empty", "-m", "Later commit")
        self.failure("does not match", "--component", "Engine=1", "--commit", self.git("rev-parse", "HEAD"))

    def test_lock_must_match_selected_commit(self):
        lock = self.write("Cargo.lock", "version = 4\n")
        self.commit_locks(lock)
        original = lock.read_bytes()
        external = self.root / lock.name
        external.write_bytes(original)
        untracked = self.write("untracked.lock", original.decode())
        missing = self.repo / "missing.lock"
        for selection in ("HEAD in build info", "historical build info", "explicit commit"):
            if selection == "historical build info":
                lock.write_bytes(b"version = 3\n")
                self.git("add", str(lock), str(untracked))
                self.git("commit", "--quiet", "-m", "Update lock")
                self.failure("differs from commit", "--lock", lock)
            flags = ("--commit", self.commit[:12]) if selection == "explicit commit" else ()
            for path, error in ((external, "inside the repository"), (untracked, "not tracked"),
                                (missing, "Missing"), (lock, "differs from commit")):
                with self.subTest(selection=selection, path=path):
                    if path == lock:
                        lock.write_bytes(original.replace(b"\n", b"\r\n"))
                    self.failure(error, "--lock", path, *flags)
            lock.write_bytes(original)
            self.out = self.root / selection
            self.verify_archive("--lock", lock, *flags)
            self.out = self.root / "archive"

    def test_missing_empty_and_symlink_artifacts(self):
        link = self.repo / "link.zip"
        link.symlink_to(self.artifact)
        for artifact, message in ((self.repo / "missing.zip", "Missing"), (self.write("empty.zip", ""), "empty"),
                                  (link, "symlink")):
            with self.subTest(artifact=artifact):
                self.failure(message, "--component", "Engine=1", artifact=artifact)

    def test_invalid_lock_leaves_no_output(self):
        for name, content in (("other.lock", '{"unknown": true}'), ("Cargo.lock", "package = {}"),
                              ("package-lock.json", '{"lockfileVersion": 1, "packages": {"": {}}}')):
            with self.subTest(name=name):
                lock = self.write(name, content)
                self.commit_locks(lock)
                self.failure("Invalid lock", "--lock", lock)

    def test_package_swift_option_removed(self):
        self.failure("unrecognized arguments: --package-swift", "--component", "Engine=1",
                     "--package-swift", "Package.swift")

    def test_npm_occurrences_and_peers(self):
        packages = {
            "": {"dependencies": {"left": "1", "right": "1"}},
            "node_modules/left": {"version": "1", "dependencies": {"same": "1"}},
            "node_modules/right": {"version": "1", "dependencies": {"same": "1"}},
            "node_modules/left/node_modules/same": {
                "version": "1", "peerDependencies": {"peer": "*", "optional-peer": "*"},
                "peerDependenciesMeta": {"optional-peer": {"optional": True}},
                "dependencies": {"optional": "*"}, "optionalDependencies": {"optional": "*"},
            },
            "node_modules/right/node_modules/same": {"version": "1", "peerDependencies": {"peer": "*"}},
            "node_modules/left/node_modules/peer": {"version": "1"},
            "node_modules/right/node_modules/peer": {"version": "2"},
        }
        lock = self.write("package-lock.json", json.dumps({"lockfileVersion": 3, "packages": packages}))
        self.commit_locks(lock)
        components, edges, _ = self.verify_archive("--lock", lock)
        left, = edges["pkg:npm/left@1"]
        right, = edges["pkg:npm/right@1"]
        self.assertNotEqual(left, right)
        self.assertEqual(components[left]["purl"], components[right]["purl"])
        self.assertEqual(edges[left], {"pkg:npm/peer@1"})
        self.assertEqual(edges[right], {"pkg:npm/peer@2"})

    def test_npm_missing_required_dependencies(self):
        for field in ("dependencies", "peerDependencies"):
            with self.subTest(field=field):
                lock = self.write("package-lock.json", json.dumps({
                    "lockfileVersion": 3, "packages": {"": {field: {"missing": "1"}}},
                }))
                self.commit_locks(lock)
                self.failure("Missing required npm dependency: missing", "--lock", lock)

    def test_output_inside_repo(self):
        self.out = self.repo / "archive"
        self.failure("inside the repository", "--component", "Engine=1")

    def test_duplicate_basename(self):
        folder = self.repo / "other"
        folder.mkdir()
        other = folder / self.artifact.name
        other.write_bytes(b"other artifact")
        self.failure("Duplicate", "--component", "Engine=1", "--artifact", other)

    def test_second_run_cannot_overwrite_first(self):
        fixed = datetime(2026, 12, 14, tzinfo=UTC)
        with patch.object(release_archive, "datetime") as clock:
            clock.now.return_value = fixed
            # Freeze the clock so both invocations select the same directory.
            namespace = argparse.Namespace(product="Local Product", version="1.2.3", repo=self.repo,
                                          out=self.out, artifact=[self.artifact], lock=[], component=["Engine=1"],
                                          commit=None, build_info=self.info)
            directory = release_archive.archive(namespace)
            saved = {path.name: path.read_bytes() for path in directory.iterdir()}
            with self.assertRaises(FileExistsError):
                release_archive.archive(namespace)
            self.assertEqual({path.name: path.read_bytes() for path in directory.iterdir()}, saved)
            self.assertEqual(list(directory.parent.iterdir()), [directory])


if __name__ == "__main__":
    unittest.main()
