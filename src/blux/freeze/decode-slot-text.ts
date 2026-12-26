import { TextNode } from "node-html-parser";

/**
 * The page text of a text slot. A slot's `text` is the export's HTML source,
 * entities and all, so a seed that writes it into a rich-text field decodes it
 * once here. Decoding with node-html-parser's own TextNode, the decoder its
 * `.text` uses, reads no tags, so "3 < 4" and "a <b>" stay as written.
 */
export function decodeSlotText(text: string): string {
  return new TextNode(text).text;
}
