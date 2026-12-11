// Untrusted text must not be able to close the block it was placed in. A saved
// memory, a client-supplied summary or a skill document is data; if it could
// emit a real closing tag it would end its block early and continue as if the
// following text were system instructions.
const DELIMITER_TAGS = [
  "memory-entry",
  "memory",
  "conversation-context",
  "skill-instructions",
  "skill-resource",
];

// Both forms are neutralised: a closing tag would end the block, and an opening
// tag would make a nested block that reads as if it came from us.
const DELIMITER = new RegExp(
  `<\\s*(/?)\\s*(${DELIMITER_TAGS.join("|")})\\s*>`,
  "gi",
);

/** Escape any delimiter tag inside untrusted text, opening or closing. */
export function neutraliseDelimiters(text) {
  return String(text ?? "").replace(
    DELIMITER,
    (match, slash, tag) => `&lt;${slash}${tag}>`,
  );
}

/** Wrap untrusted text in a named block, escaping closing tags in the payload. */
export function untrustedBlock(tag, text) {
  return `<${tag}>\n${neutraliseDelimiters(text)}\n</${tag}>`;
}
