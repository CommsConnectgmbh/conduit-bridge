"""Offline release archive tests using temporary Git repositories."""

import hashlib
import json
import re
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
        self.artifact = self.write("built product.zip", "build bytes\n")
        self.out = self.root / "archive"

    def git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.repo), *args], text=True).strip()

    def write(self, name, content):
        path = self.repo / name
        path.write_text(content, encoding="utf-8")
        return path

    def arguments(self, *extra, artifact=None):
        path = self.artifact if artifact is None else artifact
        return ["--product", "Local Product", "--version", "1.2.3",
                "--repo", str(self.repo), "--out", str(self.out),
                "--artifact", str(path), *map(str, extra)]

    def cli(self, *extra, artifact=None):
        return subprocess.run([sys.executable, "-B", str(TOOL), *self.arguments(*extra, artifact=artifact)],
                              capture_output=True, text=True, cwd=self.repo)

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
                components, edges, coverage = self.verify_archive("--lock", lock)
                a, b1, b2, opt, shared = ("pkg:npm/" + ident for ident in
                                          ("%40scope/a@1.0", "b@1.0", "b@2.0", "opt@1.0", "shared@1.0"))
                self.assertEqual(set(components), {a, b1, b2, opt, shared})
                self.assertEqual(edges["build"], {a, b1, opt})
                self.assertEqual(edges[a], {b2, shared})
                self.assertEqual(edges[b2], {shared})
                self.assertEqual(edges[opt], {shared})
                self.assertIn(lock.name, coverage)

    def test_cargo(self):
        lock = self.write("Cargo.lock", """
version = 4
[[package]]
name = "local"
version = "1.0"
dependencies = ["crate 1.0"]
[[package]]
name = "workspace"
version = "1.0"
dependencies = ["leaf", "local"]
[[package]]
name = "crate"
version = "1.0"
source = "registry+https://example.invalid"
dependencies = ["crate 2.0 (registry+https://example.invalid)"]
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
        components, edges, _ = self.verify_archive("--lock", lock)
        first, second, leaf = "pkg:cargo/crate@1.0", "pkg:cargo/crate@2.0", "pkg:cargo/leaf@1.0"
        self.assertEqual(set(components), {first, second, leaf})
        self.assertEqual(edges["build"], {first, leaf})
        self.assertEqual(edges[first], {second})
        self.assertEqual(edges[second], {leaf})

    def test_swift_pins(self):
        for version in (2, 3):
            with self.subTest(version=version):
                self.out = self.root / f"archive-{version}"
                lock = self.write("Package.resolved", json.dumps({"version": version, "pins": [{
                    "identity": "example", "location": "https://github.com/Test/Example.git",
                    "kind": "remoteSourceControl", "state": {"revision": "abcd"},
                }]}))
                components, edges, _ = self.verify_archive("--lock", lock)
                self.assertEqual(set(components), {"pkg:swift/github.com/Test/Example@abcd"})
                self.assertEqual(edges["build"], set(components))

    def test_swift_without_dependencies(self):
        manifest = self.write("Package.swift", 'import PackageDescription\nlet p = Package(name: "Local")\n')
        components, edges, coverage = self.verify_archive("--package-swift", manifest)
        self.assertFalse(components)
        self.assertFalse(edges["build"])
        self.assertIn(manifest.name, coverage)

    def test_declared_component_and_build_info(self):
        self.tracked.write_text("dirty after local build\n")
        info = self.write("build.txt", f"commit: {self.commit}\n")
        components, edges, coverage = self.verify_archive("--build-info", info, "--component", "Engine=2.1")
        self.assertEqual(edges["build"], set(components))
        self.assertIn("declared", coverage)
        self.assertIn({"name": "local:provenance", "value": "declared"},
                      components["declared:Engine=2.1"]["properties"])

    def test_dirty_tree(self):
        self.tracked.write_text("dirty\n")
        self.failure("dirty", "--component", "Engine=1")

    def test_wrong_build_info_commit(self):
        self.git("commit", "--quiet", "--allow-empty", "-m", "Later commit")
        info = self.write("build.txt", f"commit: {self.commit}\n")
        self.failure("does not match", "--component", "Engine=1", "--commit", self.git("rev-parse", "HEAD"),
                     "--build-info", info)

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
                self.failure("Invalid lock", "--lock", self.write(name, content))

    def test_package_swift_with_dependency(self):
        for call in ('.package(url: "https://example.invalid/dep")', '. /* note */ package\n (path: "../dep")'):
            manifest = self.write("Package.swift", f"let p = Package(dependencies: [{call}])")
            self.failure("Swift manifest contains", "--package-swift", manifest)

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
        args = self.arguments("--component", "Engine=1")
        with patch.object(release_archive, "datetime") as clock:
            clock.now.return_value = fixed
            # Freeze the clock so both invocations select the same directory.
            import argparse
            namespace = argparse.Namespace(product="Local Product", version="1.2.3", repo=self.repo,
                                          out=self.out, artifact=[self.artifact], lock=[], component=["Engine=1"],
                                          commit=None, package_swift=None, build_info=None)
            directory = release_archive.archive(namespace)
            saved = {path.name: path.read_bytes() for path in directory.iterdir()}
            self.artifact.write_bytes(b"new build")
            with self.assertRaises(FileExistsError):
                release_archive.archive(namespace)
            self.assertEqual({path.name: path.read_bytes() for path in directory.iterdir()}, saved)
            self.assertEqual(list(directory.parent.iterdir()), [directory])
            self.assertIn(str(directory.parent.parent), args)


if __name__ == "__main__":
    unittest.main()
