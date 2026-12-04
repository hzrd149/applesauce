# applesauce-content

Parsers that turn note content into a NAST syntax tree of text, links, mentions, hashtags, emojis, media, and Cashu tokens. Render the tree with [`applesauce-react`](../react/README.md) or your own renderer, or use the remark plugins for markdown content.

## Installation

```bash
npm install applesauce-content
pnpm add applesauce-content
bun add applesauce-content
deno add npm:applesauce-content
```

## Example

```ts
import { getParsedContent } from "applesauce-content/text";

const tree = getParsedContent(event);

for (const node of tree.children) {
  if (node.type === "text") console.log(node.value);
  if (node.type === "mention") console.log(node.decoded);
}
```

## Key exports

- `applesauce-content/text` - `getParsedContent` and text transformers for kind 1 style content
- `applesauce-content/markdown` - remark plugins for nostr mentions and Blossom links
- `applesauce-content/nast` - NAST node types and tree utilities

## Documentation

- [Text content guide](https://applesauce.build/apps/content/text)
- [Markdown guide](https://applesauce.build/apps/content/markdown)
- [API reference](https://applesauce.build/typedoc/modules/applesauce-content.html)
