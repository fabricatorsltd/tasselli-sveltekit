import { describe, expect, it } from 'vitest';
import { kitMessagesIt } from './messages-it.js';
import { createTranslate, formatMessage } from './messages.js';

describe('translations', () => {
  it('formats placeholders and leaves an unknown one as written', () => {
    expect(formatMessage('Type {phrase} to confirm', { phrase: 'acme' })).toBe('Type acme to confirm');
    expect(formatMessage('{a} and {b}', { a: 1 })).toBe('1 and {b}');
    expect(formatMessage('\\{literal\\}')).toBe('{literal}');
  });

  it('answers the English default, a table override or a function, falling back per key', () => {
    expect(createTranslate()('kit.dialog.close')).toBe('Close');
    const table = createTranslate(() => ({ 'kit.dialog.close': 'Chiudi' }));
    expect(table('kit.dialog.close')).toBe('Chiudi');
    expect(table('kit.confirm.cancel')).toBe('Cancel');
    const fn = createTranslate(() => (key, params) => (key === 'kit.confirm.typed_label' ? `Scrivi ${params?.phrase}` : undefined));
    expect(fn('kit.confirm.typed_label', { phrase: 'x' })).toBe('Scrivi x');
    expect(fn('kit.confirm.cancel')).toBe('Cancel');
  });

  it('reads the source on every call', () => {
    let current: Record<string, string> | undefined;
    const t = createTranslate(() => current);
    expect(t('kit.dialog.close')).toBe('Close');
    current = { 'kit.dialog.close': 'Fermer' };
    expect(t('kit.dialog.close')).toBe('Fermer');
  });
});

describe('the sign-out of another session', () => {
  it('says a trusted device may ask only for the password', () => {
    expect(createTranslate()('kit.security.session_revoke_text')).toContain('trusted device');
    expect(createTranslate(() => kitMessagesIt)('kit.security.session_revoke_text')).toContain('dispositivo attendibile');
  });
});
