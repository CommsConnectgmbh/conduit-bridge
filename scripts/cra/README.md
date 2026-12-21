# Release archive (Cyber Resilience Act, Regulation (EU) 2024/2847)

Run for every release from a clean checkout of the release commit:

```sh
scripts/cra/archive-release.sh /Volumes/Code/Projects/_cra-archiv/conduit-bridge/<version>
```

It builds the release and stores, from that one commit: the tarball, `source.tar.gz`
(`git archive`), `sbom.cdx.json` (CycloneDX, `npm sbom` 11.20.0 from `package-lock.json`),
`release.txt` and `SHA256SUMS`. Sign and publish the tarball from `<folder>/public`
(see `RELEASE_SIGNING.md`), so that the published bytes are the archived ones.

Limits of the bill of materials: it lists the npm production dependencies in `package-lock.json`.
Not listed: Node.js itself, code ported into `src/` (see `THIRD-PARTY-NOTICES.md`), the speech
runtime in `src/speech-runtime.lock.json`, models downloaded at run time, and the
stepping-stone channel.
