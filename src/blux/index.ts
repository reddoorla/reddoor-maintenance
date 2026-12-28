// Light subpath, `@reddoorla/maintenance/blux`, for seeds that write a frozen
// slot's text into Prismic. It imports only node-html-parser, so a fleet site
// loads it without the central-only devDependencies the root entry needs.
export { decodeSlotText } from "./freeze/decode-slot-text.js";
