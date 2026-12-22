/**
 * The child prompt is passed to `pi` as the last bare CLI argument, where an
 * argument starting with `@` is treated as a file include and one starting
 * with `-` as an option. Prefix a newline in that case so the prompt is
 * always read as plain text; any other prompt is returned unchanged.
 */
export function safePrompt(prompt: string): string {
  return prompt.startsWith("@") || prompt.startsWith("-") ? `\n${prompt}` : prompt;
}
