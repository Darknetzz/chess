// Small shared helpers.

/** Escape text for use in HTML (element content and quoted attributes). */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const USERNAME_RE = /^[A-Za-z0-9_-]{3,24}$/;
