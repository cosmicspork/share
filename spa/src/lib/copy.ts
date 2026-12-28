/**
 * Put text on the clipboard. False when the browser would not: the caller then
 * shows the text to be copied by hand.
 */
export async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
