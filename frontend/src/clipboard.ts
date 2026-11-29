/** The Clipboard API needs a secure context; self-hosted installs are often plain HTTP on a LAN address. */
export async function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text)
    return
  }
  const field = document.createElement('textarea')
  field.value = text
  field.setAttribute('readonly', '')
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
  document.body.appendChild(field)
  field.select()
  try {
    // The fallback for pages without the Clipboard API, where execCommand is the only way to copy.
    // oxlint-disable-next-line typescript/no-deprecated
    if (!document.execCommand('copy')) throw new Error('Copy was blocked')
  } finally {
    document.body.removeChild(field)
  }
}
