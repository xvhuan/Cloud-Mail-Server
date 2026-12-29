import DOMPurify from 'dompurify'

DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName !== 'A' || node.getAttribute('target')?.toLowerCase() !== '_blank') return
    const rel = new Set((node.getAttribute('rel') || '').split(/\s+/).filter(Boolean))
    rel.add('noopener')
    rel.add('noreferrer')
    node.setAttribute('rel', [...rel].join(' '))
})

export function sanitizeEmailHtml(html, { returnDom = false } = {}) {
    return DOMPurify.sanitize(html || '', {
        RETURN_DOM: returnDom,
        WHOLE_DOCUMENT: true,
        ADD_ATTR: ['target'],
    })
}

export function escapeEmailText(value) {
    const span = document.createElement('span')
    span.textContent = value ?? ''
    return span.innerHTML
}
