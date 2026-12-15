# applesauce-content

## 7.1.1

### Patch Changes

- 5a14341: Reduce text content parsing overhead while preserving nested tree traversal and callback mutations.
- f4f1d48: Render hashtags even when the event has no matching `t` tag.
- Updated dependencies
  - applesauce-core@7.2.0

## 7.1.0

### Patch Changes

- 19a10c5: Update runtime dependencies to their latest stable releases
- Updated dependencies
  - applesauce-common@7.1.0
  - applesauce-core@7.1.0

## 7.0.0

### Major Changes

- 5727e85: Cache `getParsedContent` results with custom transformers under a key per transformer array instead of `TextNoteContentSymbol`, and skip caching content overrides unless a `cacheKey` is passed

### Patch Changes

- 05b64ef: Update cashu-ts dependencies to require the latest stable 4.11.0 release
- 0028a38: Avoid redundant URL and hash parsing when extracting media attachments
- 0028a38: Avoid repeated URL parsing when rendering note links
- 5212a3d: Avoid scanning sibling arrays for text nodes that produce no replacements during content transformation
- Updated dependencies
  - applesauce-common@7.0.0
  - applesauce-core@7.0.0

## 6.2.0

### Minor Changes

- d11e562: Upgrade `@cashu/cashu-ts` to v4 (proof amounts are now `Amount` value objects; `getDecodedToken` requires keyset ids)

### Patch Changes

- Updated dependencies
  - applesauce-common@6.2.0
  - applesauce-core@6.2.0

## 6.1.0

### Minor Changes

- 64c5be2: Add `imeta` tag handling for links in content
- 58af482: Add opt-in `remarkCashuTokens` transformer at `applesauce-content/markdown/cashu`
- 58af482: Move lightning invoice parsing to `applesauce-content/text/lightning`
- 58af482: Move cashu token parsing to `applesauce-content/text/cashu`

## 6.0.0

### Minor Changes

- 04f7b9e: Add BUD-10 blossom URI nodes for text and markdown

### Patch Changes

- Updated dependencies
  - applesauce-core@6.0.0
  - applesauce-common@6.0.0

## 5.0.0

### Major Changes

- 8861435: Move regular expressions to applesauce-core

### Minor Changes

- b698156: Bump `@cashu/cashu-ts` to `3.1.1`
- d788f94: Remove nostr-tools dependency

### Patch Changes

- Updated dependencies
  - applesauce-common@5.0.0
  - applesauce-core@5.0.0

## 4.0.0

### Minor Changes

- f8fd5ec: Bump `nostr-tools` to `2.17`
- f8fd5ec: Bump `cashu-ts` to `2.7`

### Patch Changes

- Updated dependencies
  - applesauce-core@4.0.0

## 3.1.0

### Minor Changes

- 3ede999: Bump `nostr-tools` to `2.15`

### Patch Changes

- Updated dependencies
  - applesauce-core@3.1.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - applesauce-core@3.0.0

## 2.3.0

### Patch Changes

- 24e5130: Fix matching 10k+ long cashu strings
- Updated dependencies
  - applesauce-core@2.3.0

## 2.0.0

### Minor Changes

- 324b960: Bump `nostr-tools` to 2.13

### Patch Changes

- Updated dependencies
  - applesauce-core@2.0.0

## 1.2.0

### Minor Changes

- b611352: Add `Token` regular expressions that match things surrounded by whitespace to avoid matching in URLs

### Patch Changes

- Updated dependencies
  - applesauce-core@1.2.0

## 1.0.0

### Patch Changes

- Updated dependencies
  - applesauce-core@1.0.0

## 0.12.0

### Patch Changes

- Updated dependencies
  - applesauce-core@0.12.0

## 0.11.0

### Minor Changes

- 34e8f80: Add `getMediaAttachmentURLsFromContent` helper

### Patch Changes

- 1c35f41: Add `require` support in node v22
- Updated dependencies
  - applesauce-core@0.11.0

## 0.10.0

### Patch Changes

- 69d08da: Fix URL regexp
- 26264fc: Bump nostr-tools package
- Updated dependencies
  - applesauce-core@0.10.0

## 0.9.0

### Minor Changes

- 493aee0: Bump nostr-tools to 2.10
- 39ce82d: Remove dependency on linkifyjs
- 64dfba1: Update cashu-ts to v2
- 7897d2a: Add support for lightning invoices in content
- 1c98217: Rename `getParsedTextContent` to `getParedContent`
- 1c98217: Add cacheKey to `getParedContent`

### Patch Changes

- 8b19ac4: Fix EOL metadata processor
- Updated dependencies
  - applesauce-core@0.9.0

## 0.8.0

### Minor Changes

- fcde36a: Cleanup root exports

### Patch Changes

- Updated dependencies
  - applesauce-core@0.8.0

## 0.7.0

### Minor Changes

- 8056e31: Add option for additional transformers
- ff630a2: Add support for custom emojis
- 848bb02: Add `galleries` transformers

### Patch Changes

- Updated dependencies
  - applesauce-core@0.7.0
