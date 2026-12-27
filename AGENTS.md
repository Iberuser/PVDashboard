# Agent Rules

### Coding & Output Rules

1. **Readability First:** Never output minified, compressed, or single-line code blocks. Use clear vertical spacing,
   standard indentation, and descriptive multi-character names for variables/functions (no single-letter variables
   outside basic loop counters).
2. **Docblocks:** Add a docblock only when name, signature and body don't make the behavior obvious at a
   glance. Describe behavior from an outside perspective and list special cases/edge cases if any exist.
   Omit `@param`/`@returns` lines that only restate names or types. Self-explanatory and one-line
   functions get no docblock.
3. **Inline Comments:** Write purposeful comments explaining the "why" for complex logic. No dead/commented-out code.
4. **Architecture:** Prefer early returns to reduce nesting. Keep functions focused and modular.
5. **No Hardcoded Secrets or Private Data:** This project is public. Never hardcode sensitive information like keys or
   private personal data (such as real coordinates or local file paths). Templates like .env.example, as well as default
   values in code must use generic placeholders.
