/**
 * Clipboard copy helper that works in both HTTPS secure contexts and campus
 * HTTP origins (`http://10.1.234.2`) where `navigator.clipboard` is undefined
 * or blocked by browser security policy.
 */

function fallbackCopyWithTextarea(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.setAttribute('aria-hidden', 'true');
  textarea.tabIndex = -1;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.width = '1px';
  textarea.style.height = '1px';
  textarea.style.padding = '0';
  textarea.style.border = '0';
  textarea.style.outline = 'none';
  textarea.style.boxShadow = 'none';
  textarea.style.background = 'transparent';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  document.body.appendChild(textarea);

  let copied = false;
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    if (textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
    if (active && active.isConnected) {
      active.focus({ preventScroll: true });
    }
  }
  return copied;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  const isExplicitInsecureContext = typeof window !== 'undefined' && window.isSecureContext === false;
  if (
    !isExplicitInsecureContext &&
    typeof navigator !== 'undefined' &&
    typeof navigator.clipboard?.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to the legacy textarea + execCommand path below.
    }
  }
  return fallbackCopyWithTextarea(text);
}
