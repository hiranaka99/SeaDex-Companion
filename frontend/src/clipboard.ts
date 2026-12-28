export async function copyText(text: string) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text)
    return
  }
  const field = document.createElement('textarea')
  field.value = text
  field.setAttribute('readonly', '')
  field.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
  const focused = document.activeElement
  // An open dialog makes the rest of the page inert: a field outside it copies nothing, though the browser reports success.
  const host = [...document.querySelectorAll('dialog:modal')].pop() ?? document.body
  host.appendChild(field)
  field.select()
  try {
    // oxlint-disable-next-line typescript/no-deprecated
    if (!document.execCommand('copy')) throw new Error('Copy was blocked')
  } finally {
    field.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
}
