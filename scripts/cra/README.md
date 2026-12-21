# Release archive

Cyber Resilience Act (Regulation (EU) 2024/2847): keep every delivered build together with its checksum, source commit and a CycloneDX software bill of materials.

Commit all lock files before building from a clean checkout. Immediately after the build, record the artifacts while tracked files are still clean. Choose a new build-info file for each build. Then archive the same artifacts and lock files. The archive verifies the artifact checksums and compares each lock file byte for byte with the recorded commit.

```sh
node scripts/build-release.mjs --out <public>
python3 scripts/cra/release_archive.py record --repo . --out-file <new build-info file> \
  --artifact <public>/bridge/v3/bridge.tar.gz
python3 scripts/cra/release_archive.py --product "Conduit Bridge" --version <version> \
  --build-info <that build-info file> --lock package-lock.json \
  --artifact <public>/bridge/v3/bridge.tar.gz
```

The tool requires Python 3.11 or newer and creates a new archive under `/Volumes/Code/Projects/_cra-archiv/` by default.

The bill of materials is marked `incomplete`: it lists what the given lock files and declarations contain.

Run tests with `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s scripts/cra`.
