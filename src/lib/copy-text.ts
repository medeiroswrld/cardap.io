// Copies `text`, which `field` shows on screen. In-app browsers (Instagram, Facebook) may lack
// navigator.clipboard or refuse it: then the field stays selected and the old copy command is
// tried. False means the person has to copy the selected text by hand.
export async function copyText(text: string, field: HTMLTextAreaElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (!field) return false;
    field.focus();
    field.select();
    // iOS ignores select() on read-only fields.
    field.setSelectionRange(0, text.length);
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    }
  }
}
