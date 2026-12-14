# Release archive

Cyber Resilience Act (Regulation (EU) 2024/2847): keep every delivered build together with its checksum, source commit and a CycloneDX software bill of materials.

Run once per release, after the build. It copies the files to `/Volumes/Code/Projects/_cra-archiv/` (never overwrites). Needs Python 3.11 or newer.

```sh
node scripts/build-release.mjs --out <public>
python3 scripts/cra/release_archive.py --product "Conduit Bridge" --version <version> \
  --lock package-lock.json --artifact <public>/bridge/v3/bridge.tar.gz
```

The bill of materials is marked `incomplete`: it lists what the given lock files and declarations contain.

Tests: `python3 -m unittest discover -s scripts/cra`
