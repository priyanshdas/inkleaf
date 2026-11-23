# Share securely test files

Made by InkLeaf 3.x's own code (`src/shared/lock.ts`, `src/shared/pickup.ts`
and `wrapLocked` in `src/renderer/secure-share.ts`, with pdf-lib 1.17.1),
so the engine's tests prove 4.0 opens what 3.x locked and sent.

- `vectors.json`: a test device key (PKCS#8, as 3.x stored it), its receive
  code, a pickup code with its id, check and delete token, its QR link, and
  a few base32 and code-tidying results.
- `locked-by-3x.bin`: `sample.pdf` locked for that device, named
  "Menu – carta dei vini.pdf".
- `locked-by-3x.pdf`: the same, wrapped as 3.x saves it.
- `pickup-by-3x.bin`: `sample.pdf` sealed with the pickup code, named "Ricevuta.pdf".

The key here is only for these tests.
